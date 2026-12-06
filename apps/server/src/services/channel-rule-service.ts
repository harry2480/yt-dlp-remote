import { randomUUID } from 'node:crypto';
import type {
	ChannelRuleResponse,
	CreateChannelRuleRequest,
	UpdateChannelRuleRequest,
} from '@app/shared';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { AppDatabase } from '../database/client';
import { channelRules, channels, events } from '../database/schema';

/**
 * 定期録画ルール（チャンネルを監視する時間帯）の登録・管理（要件定義 FR-015、§9.10.1）。
 * 予約は前もって作らない。監視ループがルールを読み、時間帯の中だけチャンネルを確認する（@app/shared の channel-rule-window.ts）
 */

type ServiceDeps = {
	db: AppDatabase;
	now?: () => Date;
	newId?: () => string;
};

type ChannelRuleRow = typeof channelRules.$inferSelect;

export type ChannelRuleError = { code: 'channel_not_found' } | { code: 'rule_not_found' };

type Result<T> = ({ ok: true } & T) | { ok: false; error: ChannelRuleError };

/** 時間帯の判定に使う形 */
type ChannelRuleWindowRow = {
	daysOfWeek: number[];
	startTime: string;
	durationMinutes: number;
	validUntil: string | null;
	enabled: boolean;
};

/** 保存した曜日の JSON 配列を読む。壊れていれば空（どの曜日にも始まらない）とみなす */
function parseDaysOfWeek(value: string): number[] {
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed)
			? parsed.filter((v): v is number => Number.isInteger(v) && v >= 0 && v <= 6)
			: [];
	} catch {
		return [];
	}
}

function toWindow(row: ChannelRuleRow): ChannelRuleWindowRow {
	return {
		daysOfWeek: parseDaysOfWeek(row.daysOfWeek),
		startTime: row.startTime,
		durationMinutes: row.durationMinutes,
		validUntil: row.validUntil,
		enabled: row.enabled,
	};
}

export function toChannelRuleResponse(row: ChannelRuleRow): ChannelRuleResponse {
	return {
		id: row.id,
		channelId: row.channelId,
		...toWindow(row),
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
	};
}

function recordEvent(
	db: Pick<AppDatabase, 'insert'>,
	newId: () => string,
	eventType: string,
	payload: unknown,
	now: Date,
) {
	db.insert(events)
		.values({
			id: newId(),
			eventType,
			severity: 'info',
			payload: JSON.stringify(payload),
			createdAt: now,
		})
		.run();
}

function channelExists(db: Pick<AppDatabase, 'select'>, channelId: string): boolean {
	return (
		db.select({ id: channels.id }).from(channels).where(eq(channels.id, channelId)).get() !==
		undefined
	);
}

function findRule(
	db: Pick<AppDatabase, 'select'>,
	channelId: string,
	ruleId: string,
): ChannelRuleRow | undefined {
	return db
		.select()
		.from(channelRules)
		.where(and(eq(channelRules.id, ruleId), eq(channelRules.channelId, channelId)))
		.get();
}

/** チャンネルのルール一覧（登録した順）。チャンネルが無ければ channel_not_found */
export function listChannelRules(
	deps: ServiceDeps,
	channelId: string,
): Result<{ rules: ChannelRuleRow[] }> {
	if (!channelExists(deps.db, channelId)) {
		return { ok: false, error: { code: 'channel_not_found' } };
	}
	const rules = deps.db
		.select()
		.from(channelRules)
		.where(eq(channelRules.channelId, channelId))
		.orderBy(asc(channelRules.createdAt), asc(sql`rowid`))
		.all();
	return { ok: true, rules };
}

/** 監視ループ用。チャンネルごとのルール（時間帯の判定に使う形）。ルールの無いチャンネルは含まない */
export function listRuleWindowsByChannel(deps: ServiceDeps): Map<string, ChannelRuleWindowRow[]> {
	const byChannel = new Map<string, ChannelRuleWindowRow[]>();
	for (const row of deps.db.select().from(channelRules).all()) {
		const list = byChannel.get(row.channelId) ?? [];
		list.push(toWindow(row));
		byChannel.set(row.channelId, list);
	}
	return byChannel;
}

/** 監視ループ・自動録画の作成用。1 つのチャンネルのルール（時間帯の判定に使う形）。トランザクションの中でも使える */
export function listRuleWindows(
	db: Pick<AppDatabase, 'select'>,
	channelId: string,
): ChannelRuleWindowRow[] {
	return db
		.select()
		.from(channelRules)
		.where(eq(channelRules.channelId, channelId))
		.all()
		.map(toWindow);
}

/** ルールを登録する */
export function createChannelRule(
	deps: ServiceDeps,
	channelId: string,
	input: CreateChannelRuleRequest,
): Result<{ rule: ChannelRuleRow }> {
	const now = (deps.now ?? (() => new Date()))();
	const newId = deps.newId ?? randomUUID;
	return deps.db.transaction((tx): Result<{ rule: ChannelRuleRow }> => {
		if (!channelExists(tx, channelId)) return { ok: false, error: { code: 'channel_not_found' } };
		const row: ChannelRuleRow = {
			id: newId(),
			channelId,
			daysOfWeek: JSON.stringify(input.daysOfWeek),
			startTime: input.startTime,
			durationMinutes: input.durationMinutes,
			validUntil: input.validUntil,
			enabled: input.enabled,
			createdAt: now,
			updatedAt: now,
		};
		tx.insert(channelRules).values(row).run();
		recordEvent(tx, newId, 'channel_rule.created', { channelId, ruleId: row.id }, now);
		return { ok: true, rule: row };
	});
}

/** ルールを変更する。変更する項目だけを受け取る */
export function updateChannelRule(
	deps: ServiceDeps,
	channelId: string,
	ruleId: string,
	patch: UpdateChannelRuleRequest,
): Result<{ rule: ChannelRuleRow }> {
	const now = (deps.now ?? (() => new Date()))();
	const newId = deps.newId ?? randomUUID;
	return deps.db.transaction((tx): Result<{ rule: ChannelRuleRow }> => {
		if (!channelExists(tx, channelId)) return { ok: false, error: { code: 'channel_not_found' } };
		const current = findRule(tx, channelId, ruleId);
		if (!current) return { ok: false, error: { code: 'rule_not_found' } };
		const changes: Partial<ChannelRuleRow> = {
			...(patch.daysOfWeek !== undefined ? { daysOfWeek: JSON.stringify(patch.daysOfWeek) } : {}),
			...(patch.startTime !== undefined ? { startTime: patch.startTime } : {}),
			...(patch.durationMinutes !== undefined ? { durationMinutes: patch.durationMinutes } : {}),
			...(patch.validUntil !== undefined ? { validUntil: patch.validUntil } : {}),
			...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
			updatedAt: now,
		};
		tx.update(channelRules).set(changes).where(eq(channelRules.id, ruleId)).run();
		recordEvent(
			tx,
			newId,
			'channel_rule.updated',
			{ channelId, ruleId, fields: Object.keys(patch) },
			now,
		);
		return { ok: true, rule: { ...current, ...changes } };
	});
}

/** ルールを削除する。録画中の録画には影響しない */
export function deleteChannelRule(
	deps: ServiceDeps,
	channelId: string,
	ruleId: string,
): Result<{ rule: ChannelRuleRow }> {
	const now = (deps.now ?? (() => new Date()))();
	const newId = deps.newId ?? randomUUID;
	return deps.db.transaction((tx): Result<{ rule: ChannelRuleRow }> => {
		if (!channelExists(tx, channelId)) return { ok: false, error: { code: 'channel_not_found' } };
		const current = findRule(tx, channelId, ruleId);
		if (!current) return { ok: false, error: { code: 'rule_not_found' } };
		tx.delete(channelRules).where(eq(channelRules.id, ruleId)).run();
		recordEvent(tx, newId, 'channel_rule.deleted', { channelId, ruleId }, now);
		return { ok: true, rule: current };
	});
}

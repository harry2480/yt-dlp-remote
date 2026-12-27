import type { TailscaleStatusResponse } from '@app/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
	TailscaleCardBody,
	TailscaleStatus,
	tailscaleCardNeedsAttention,
	tailscaleNeedsAttention,
} from './tailscale-status';

function status(overrides: Partial<TailscaleStatusResponse> = {}): TailscaleStatusResponse {
	return {
		state: 'connected',
		backendState: 'Running',
		cliFound: true,
		serve: 'configured',
		funnel: 'off',
		dnsName: 'mac.example.ts.net',
		serveCommand: 'tailscale serve --bg 3000',
		checkedAt: '2026-12-06T00:00:00.000Z',
		...overrides,
	};
}

describe('Tailscale の状態', () => {
	it('接続中で Serve が設定済みなら、注意を出さずコマンドも案内しない', () => {
		const html = renderToStaticMarkup(<TailscaleStatus status={status()} />);
		expect(html).toContain('接続中');
		expect(html).toContain('Serve：設定済み');
		expect(html).toContain('Funnel：使っていません');
		expect(html).not.toContain('tailscale serve --bg');
		expect(tailscaleNeedsAttention(status())).toBe(false);
	});

	it('Serve が未設定なら、設定コマンドを案内する', () => {
		const value = status({ serve: 'not_configured' });
		const html = renderToStaticMarkup(<TailscaleStatus status={value} />);
		expect(html).toContain('Serve：未設定');
		expect(html).toContain('tailscale serve --bg 3000');
		expect(tailscaleNeedsAttention(value)).toBe(true);
	});

	it('未接続・CLI が無いときは、その旨を表示する', () => {
		const disconnected = status({
			state: 'disconnected',
			backendState: 'NeedsLogin',
			serve: 'unknown',
			funnel: 'unknown',
			dnsName: null,
		});
		expect(renderToStaticMarkup(<TailscaleStatus status={disconnected} />)).toContain(
			'接続していません（NeedsLogin）',
		);
		const missing = status({ state: 'unknown', cliFound: false, backendState: null });
		expect(renderToStaticMarkup(<TailscaleStatus status={missing} />)).toContain(
			'CLI が見つかりません',
		);
		expect(tailscaleNeedsAttention(disconnected)).toBe(true);
	});

	it('Funnel が有効なら警告する', () => {
		const value = status({ funnel: 'on' });
		expect(renderToStaticMarkup(<TailscaleStatus status={value} />)).toContain('Funnel が有効です');
		expect(tailscaleNeedsAttention(value)).toBe(true);
	});
});

describe('Tailscale のカード（公開オリジンの警告）', () => {
	const WARNING = '公開オリジン（LIVEKEEPER_PUBLIC_ORIGIN）が未設定です';

	it('Tailscale の状態を確認できなくても、公開オリジンが未設定なら警告する', () => {
		const html = renderToStaticMarkup(
			<TailscaleCardBody status={null} publicOriginConfigured={false} />,
		);
		expect(html).toContain('確認できません');
		expect(html).toContain(WARNING);
		expect(tailscaleCardNeedsAttention(null, false)).toBe(true);
	});

	it('状態を確認できたときも、公開オリジンが未設定なら警告する', () => {
		const html = renderToStaticMarkup(
			<TailscaleCardBody status={status()} publicOriginConfigured={false} />,
		);
		expect(html).toContain('接続中');
		expect(html).toContain(WARNING);
		expect(tailscaleCardNeedsAttention(status(), false)).toBe(true);
	});

	it('公開オリジンを設定していれば警告しない', () => {
		expect(
			renderToStaticMarkup(<TailscaleCardBody status={null} publicOriginConfigured />),
		).not.toContain(WARNING);
		expect(tailscaleCardNeedsAttention(null, true)).toBe(false);
		expect(tailscaleCardNeedsAttention(status(), true)).toBe(false);
		expect(tailscaleCardNeedsAttention(status({ funnel: 'on' }), true)).toBe(true);
	});
});

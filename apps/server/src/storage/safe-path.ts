import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

/**
 * 許可ルート配下のパスだけを扱うための検証（要件定義 §15.7）。
 * パストラバーサル（`..`、絶対パス）と、シンボリックリンクによるルート外への逸脱を拒否する。
 */

export class PathOutsideRootError extends Error {
	constructor() {
		super('許可された保存先の外にあるパスは使えません');
		this.name = 'PathOutsideRootError';
	}
}

function isInside(root: string, target: string): boolean {
	const relative = path.relative(root, target);
	return (
		relative === '' ||
		(relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
	);
}

/**
 * 存在する最も深い祖先までシンボリックリンクを解決し、残りを付け足した実パスを返す。
 * リンク先が存在しないシンボリックリンク（切れたリンク）も「存在する」ものとして扱い、
 * 解決できなければ拒否する（検証の後にリンク先を作られて外へ書き込まれるのを防ぐ）。
 */
function resolveRealPath(target: string): string {
	let existing = target;
	const rest: string[] = [];
	while (!lstatSync(existing, { throwIfNoEntry: false })) {
		const parent = path.dirname(existing);
		if (parent === existing) break;
		rest.unshift(path.basename(existing));
		existing = parent;
	}
	try {
		return path.join(realpathSync(existing), ...rest);
	} catch {
		throw new PathOutsideRootError();
	}
}

/**
 * 絶対パス target が root 配下にあることを、シンボリックリンクを解決したうえで確かめる。
 * 存在しないパスは、存在する祖先で判定する。
 */
export function assertWithinRoot(root: string, target: string): string {
	if (!path.isAbsolute(root) || !path.isAbsolute(target) || /\0/.test(root + target)) {
		throw new PathOutsideRootError();
	}
	const normalized = path.resolve(target);
	if (!isInside(path.resolve(root), normalized)) throw new PathOutsideRootError();
	const realRoot = realpathSync(root);
	if (!isInside(realRoot, resolveRealPath(normalized))) throw new PathOutsideRootError();
	return normalized;
}

/** root からの相対パスを解決する。`..` や絶対パスでルートの外に出るものは拒否する */
export function resolveWithinRoot(root: string, relativePath: string): string {
	if (path.isAbsolute(relativePath) || /\0/.test(relativePath)) {
		throw new PathOutsideRootError();
	}
	return assertWithinRoot(root, path.resolve(root, relativePath));
}

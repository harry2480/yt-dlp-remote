---
description: UIコンポーネントを作成・修正する。shadcn/ui と Tailwind CSS で実装する
---

# UI デザインスキル

利用者が「〇〇な画面を作って」「デザインを変えて」と指示したときに適用する。デザイン方針は [要件定義 §12.1](../../../docs/要件定義.md) に従う。

## 使うUIスタック

- shadcn/ui（`apps/web/src/components/ui/`）
- Tailwind CSS
- Lucide（アイコン）

## shadcn/ui コンポーネントの追加

```bash
cd apps/web && pnpm dlx shadcn@latest add {component-name}
```

## 配置

| 種類 | 配置先 |
|---|---|
| shadcn/ui の基本コンポーネント | `apps/web/src/components/ui/` |
| 共通コンポーネント | `apps/web/src/components/` |
| 機能固有のコンポーネント | `apps/web/src/features/{feature}/` |

## ルール

- モバイルファースト。スマートフォンを前提にレイアウトを組み、`md:` 以上で広げる。
- 主要な操作は少ないタップ数で完結させる。
- 録画中・待機中・失敗・停止中は色とラベルで区別する。
- 接続状態（Macへの接続）を常に表示できるようにする。
- ライト・ダークモードは OS の設定に追従する。
- アクセシビリティ：ボタンにはラベル、フォームには `label` を付ける。
- 不要なアニメーションは入れない。
- 変更後は `pnpm verify` を実行する。

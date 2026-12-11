import { Eye, EyeOff } from 'lucide-react';
import { type InputHTMLAttributes, useState } from 'react';

type PasswordInputProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>;

/**
 * 入力中の文字を表示・非表示に切り替えられるパスワード欄（要件定義 §15.2）。既定は非表示
 */
export function PasswordInput({ className, ...props }: PasswordInputProps) {
	const [visible, setVisible] = useState(false);
	return (
		<div className="relative">
			<input
				{...props}
				type={visible ? 'text' : 'password'}
				// 表示中も自動修正・大文字化・スペルチェックをさせない
				autoCapitalize="none"
				autoCorrect="off"
				spellCheck={false}
				className={`h-11 w-full rounded-md border bg-background pr-12 pl-3 text-base outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50 ${className ?? ''}`}
			/>
			<button
				type="button"
				onClick={() => setVisible((value) => !value)}
				// 押した状態（aria-pressed）で表示中かを伝えるため、名前は切り替えない
				aria-label="パスワードを表示"
				aria-pressed={visible}
				aria-controls={props.id}
				className="absolute inset-y-0 right-0 flex w-11 items-center justify-center rounded-r-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"
			>
				{visible ? (
					<EyeOff className="size-5" aria-hidden="true" />
				) : (
					<Eye className="size-5" aria-hidden="true" />
				)}
			</button>
		</div>
	);
}

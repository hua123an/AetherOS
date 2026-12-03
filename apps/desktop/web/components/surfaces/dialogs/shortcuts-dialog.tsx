import { type FC, useEffect } from "react";
import { Keyboard, X } from "../../icons.tsx";
import { formatShortcut, modifierKey } from "../../../lib/platform";

export interface ShortcutsDialogProps {
	isOpen: boolean;
	onClose: () => void;
}

interface ShortcutItem {
	keys: string[];
	description: string;
}

interface ShortcutSection {
	title: string;
	items: ShortcutItem[];
}

const SHORTCUT_SECTIONS: ShortcutSection[] = [
	{
		title: "核心交互与执行",
		items: [
			{ keys: ["⌘", "Enter"], description: "发送消息 / 实时干预" },
			{ keys: ["Enter"], description: "输入框内换行" },
			{ keys: ["⇧", "⌘", "Enter"], description: "排队到下一轮任务" },
			{ keys: ["⌘", "."], description: "强制中断当前任务生成" },
			{ keys: ["Tab"], description: "采纳复盘建议 / 补全命令" },
			{ keys: ["/"], description: "快速唤起斜杠指令清单" },
			{ keys: ["@"], description: "引用并附加工作区文件" },
		],
	},
	{
		title: "会话与视图导航",
		items: [
			{ keys: ["⌘", "N"], description: "新建对话会话" },
			{ keys: ["⌘", "B"], description: "展开 / 折叠左侧边栏" },
			{ keys: ["⌘", ","], description: "偏好设置与模型服务管理" },
			{ keys: ["⌘", "K"], description: "搜索对话与工作区项目" },
			{ keys: ["⌘", "⇧", "T"], description: "极速切换深色 / 浅色模式" },
			{ keys: ["⌘", "⇧", "E"], description: "导出当前对话为 Markdown" },
			{ keys: ["⌘", "⇧", "G"], description: "打开 Git 版本管理面板" },
			{ keys: ["⌘", "/"], description: "打开本快捷键指南" },
		],
	},
	{
		title: "弹窗与状态控制",
		items: [
			{ keys: ["Esc"], description: "关闭弹窗 / 退出补全菜单" },
		],
	},
];

export const ShortcutsDialog: FC<ShortcutsDialogProps> = ({ isOpen, onClose }) => {
	useEffect(() => {
		if (!isOpen) return;
		const handleKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.preventDefault();
				onClose();
			}
		};
		window.addEventListener("keydown", handleKeyDown);
		return () => window.removeEventListener("keydown", handleKeyDown);
	}, [isOpen, onClose]);

	if (!isOpen) return null;

	return (
		<div
			className="dialog-backdrop"
			onMouseDown={(e) => {
				if (e.target === e.currentTarget) onClose();
			}}
		>
			<div
				className="dialog dialog-shortcuts"
				role="dialog"
				aria-modal="true"
				aria-label="快捷键指南"
			>
				{/* Header */}
				<div className="dialog-header">
					<div className="dialog-shortcuts-title">
						<div className="dialog-shortcuts-badge">
							<Keyboard size={17} />
						</div>
						<div>
							<h2>快捷键指南</h2>
							<span className="dialog-subtitle">
								键盘操作速查 · 提升日常工作流效率
							</span>
						</div>
					</div>
					<button
						type="button"
						className="icon-button quiet"
						title="关闭"
						aria-label="关闭"
						onClick={onClose}
					>
						<X size={16} />
					</button>
				</div>

				{/* Sections */}
				<div className="dialog-shortcuts-sections">
					{SHORTCUT_SECTIONS.map((sec) => (
						<div key={sec.title} className="dialog-shortcuts-group">
							<span className="dialog-shortcuts-section-title">
								{sec.title}
							</span>
							<div className="dialog-shortcuts-grid">
								{sec.items.map((item) => (
									<div key={item.description} className="dialog-shortcuts-row">
										<span className="dialog-shortcuts-desc">
											{item.description}
										</span>
										<div className="dialog-shortcuts-keys">
											{[formatShortcut(item.keys.join(""))].map((shortcut) => (
												<kbd key={shortcut} className="dialog-kbd">
													{shortcut}
												</kbd>
											))}
										</div>
									</div>
								))}
							</div>
						</div>
					))}
				</div>

				{/* Footer */}
				<div className="dialog-shortcuts-footer">
					<span>
						当前平台组合键：<kbd className="dialog-kbd">{modifierKey}</kbd>（例如{" "}
						<kbd className="dialog-kbd">{formatShortcut("⌘Enter")}</kbd>）
					</span>
					<button
						type="button"
						className="button secondary"
						onClick={onClose}
					>
						关闭
					</button>
				</div>
			</div>
		</div>
	);
};

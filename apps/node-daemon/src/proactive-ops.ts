import { getUserProfile } from "./conversation-config.js";
import { ensureGoalActionCards, listActionCards, listPersonalGoals, listPersonalMemories } from "./storage.js";

/** Build the Today surface from the same persisted data used by the desktop. */
export async function getTodayBriefing(): Promise<Record<string, unknown>> {
	const [profile, goalRows, memoryResult] = await Promise.all([
		getUserProfile(),
		Promise.resolve(listPersonalGoals("active", 5)),
		Promise.resolve(listPersonalMemories({ limit: 50 })),
	]);
	ensureGoalActionCards(goalRows);
	const actionResult = listActionCards("open", 20);
	const hour = new Date().getHours();
	const nickname = typeof profile.nickname === "string" && profile.nickname.trim() ? profile.nickname.trim() : "你";
	const greeting = hour < 12
		? `早安，${nickname}！新的一天，我们来看一下今天的重点。☀️`
		: hour < 18
			? `下午好，${nickname}！喝口水，我帮你梳理一下进展。☕`
			: `晚上好，${nickname}！来看看今天的目标与收尾进展。🌙`;
	const activeGoals = goalRows;
	const topGoal = activeGoals[0];
	const dailyFocus = topGoal
		? `🎯 主线目标：${String(topGoal.title ?? "")}（当前推进度 ${Math.round(Number(topGoal.progress ?? 0) * 100)}%）`
		: "🎯 今天还没有进行中的目标，可以从一件小事开始。";
	const keyMemories = memoryResult.memories
		.filter((memory) => Number(memory.confidence ?? 0) >= 0.85)
		.slice(0, 5);
	const now = new Date().toISOString();
	return {
		date: now.slice(0, 10),
		greeting,
		dailyFocus,
		activeGoals,
		actionCards: actionResult.cards.slice(0, 5),
		keyMemories,
		generatedAt: now,
	};
}

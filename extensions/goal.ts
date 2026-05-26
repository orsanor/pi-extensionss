/**
 * Goal Extension para o pi
 *
 * Define um objetivo (goal) e o agente continua trabalhando ate
 * que a condicao seja atingida, sem precisar de prompt a cada turno.
 *
 * Comandos:
 * - /goal <condicao>  - Define um objetivo
 * - /goal             - Mostra status do goal ativo
 * - /goal clear       - Limpa o goal ativo
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

interface GoalState {
	condition: string;
	startTime: number;
	turnCount: number;
	lastReason: string;
	achieved: boolean;
}

const CLEAR_ALIASES = ["clear", "stop", "off", "reset", "none", "cancel"];
const GOAL_MAX_LENGTH = 4000;
const GOAL_ACHIEVED_MARKER = "[GOAL_ACHIEVED]";

function isAssistantMessage(m: AgentMessage): m is AssistantMessage {
	return m.role === "assistant" && Array.isArray(m.content);
}

function getTextContent(message: AssistantMessage): string {
	return message.content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

function formatDuration(ms: number): string {
	const seconds = Math.floor(ms / 1000);
	const mins = Math.floor(seconds / 60);
	const hrs = Math.floor(mins / 60);
	const secs = seconds % 60;
	if (hrs > 0) return `${hrs}h ${mins % 60}m ${secs}s`;
	if (mins > 0) return `${mins}m ${secs}s`;
	return `${secs}s`;
}

export default function goalExtension(pi: ExtensionAPI): void {
	let goal: GoalState | null = null;
	let justStarted = false;

	function updateStatus(ctx: ExtensionContext): void {
		if (goal && !goal.achieved) {
			const elapsed = Date.now() - goal.startTime;
			ctx.ui.setStatus("goal", ctx.ui.theme.fg("accent", `◎ /goal ${formatDuration(elapsed)}`));
		} else if (goal?.achieved) {
			ctx.ui.setStatus("goal", ctx.ui.theme.fg("success", `✅ /goal`));
		} else {
			ctx.ui.setStatus("goal", undefined);
		}
	}

	pi.registerCommand("goal", {
		description: "Define, verifica ou limpa um objetivo para o agente",
		handler: async (args, ctx) => {
			const arg = args.trim();

			// Clear aliases
			if (CLEAR_ALIASES.includes(arg.toLowerCase())) {
				if (!goal) {
					ctx.ui.notify("Nenhum goal ativo.", "info");
					return;
				}
				goal = null;
				justStarted = false;
				updateStatus(ctx);
				ctx.ui.notify("🛑 Goal removido.", "info");
				return;
			}

			// Show status
			if (!arg) {
				if (!goal) {
					ctx.ui.notify(
						"Nenhum goal ativo.\nUse /goal <condicao> para definir um.",
						"info",
					);
					return;
				}
				const elapsed = Date.now() - goal.startTime;
				const status = goal.achieved ? "✅ Atingido" : "⏳ Ativo";
				const lines = [
					`Status: ${status}`,
					`Condicao: ${goal.condition}`,
					`Duracao: ${formatDuration(elapsed)}`,
					`Turns avaliados: ${goal.turnCount}`,
					goal.lastReason ? `Avaliacao: ${goal.lastReason}` : "",
				].filter(Boolean);
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}

			// Validate length
			if (arg.length > GOAL_MAX_LENGTH) {
				ctx.ui.notify(
					`Condicao muito longa. Maximo: ${GOAL_MAX_LENGTH} caracteres.`,
					"error",
				);
				return;
			}

			// Set new goal
			goal = {
				condition: arg,
				startTime: Date.now(),
				turnCount: 0,
				lastReason: "",
				achieved: false,
			};
			justStarted = true;
			updateStatus(ctx);
			ctx.ui.notify(`🎯 Goal definido: ${arg}`);

			// Trigger first turn immediately with the goal as directive
			pi.sendMessage(
				{
					customType: "goal-directive",
					content: arg,
					display: true,
				},
				{ triggerTurn: true },
			);
		},
	});

	// Inject goal context before each turn
	pi.on("before_agent_start", async () => {
		if (!goal || goal.achieved) return;

		// Skip injection on the very first triggered turn since the directive is already the message
		if (justStarted) {
			justStarted = false;
			return;
		}

		return {
			message: {
				customType: "goal-context",
				content: `[GOAL ATIVO]
Voce esta trabalhando para atingir o seguinte objetivo:
"${goal.condition}"

Instrucoes:
- Continue trabalhando em direcao a este objetivo.
- Quando voce acreditar que o objetivo foi completamente atingido, inclua a tag ${GOAL_ACHIEVED_MARKER} em sua resposta.
- Se ainda nao atingiu, apenas continue o trabalho normalmente.
- Apos cada turno, o sistema verificara se o goal foi atingido e, se necessario, solicitara que voce continue.`,
				display: false,
			},
		};
	});

	// Evaluate goal after each completed turn
	pi.on("agent_end", async (event, ctx) => {
		if (!goal || goal.achieved) return;

		const lastAssistant = [...event.messages].reverse().find(isAssistantMessage);
		if (!lastAssistant) return;

		const text = getTextContent(lastAssistant);
		goal.turnCount++;

		// Check if goal achieved marker is present
		if (text.includes(GOAL_ACHIEVED_MARKER)) {
			goal.achieved = true;
			goal.lastReason = "Condicao atingida pelo agente.";
			updateStatus(ctx);
			ctx.ui.notify(
				`✅ Goal atingido!\nTurns: ${goal.turnCount}\nDuracao: ${formatDuration(Date.now() - goal.startTime)}`,
				"success",
			);
			return;
		}

		goal.lastReason = `Turn ${goal.turnCount}: goal ainda nao atingido. Continuando...`;
		updateStatus(ctx);

		// Auto-continue: send a message to trigger the next turn
		pi.sendMessage(
			{
				customType: "goal-continue",
				content: `Continue trabalhando para atingir o objetivo: ${goal.condition}`,
				display: true,
			},
			{ triggerTurn: true },
		);
	});
}

/**
 * Plan/Build Mode Extension para o pi
 *
 * Alterna entre modos de planejamento (read-only) e build (full tools)
 * com troca automatica de modelo E thinking level.
 *
 * Comandos:
 * - /plan                  - Ativa plan mode
 * - /build                 - Ativa build mode
 * - /todos                 - Mostra progresso do plano
 * - /plan model <prov/id>  - Configura modelo do plan mode
 * - /plan think <level>    - Configura thinking level do plan mode
 * - /build model <prov/id> - Configura modelo do build mode
 * - /build think <level>   - Configura thinking level do build mode
 * - /mode                  - Mostra configuracao atual
 *
 * Atalhos:
 * - Ctrl+Alt+P  - Toggle plan/build
 * - Ctrl+Alt+B  - Build mode direto
 *
 * Thinking levels: off | minimal | low | medium | high | xhigh
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key } from "@earendil-works/pi-tui";

// ---- Constantes ----

const PLAN_MODE_TOOLS = ["read", "bash", "grep", "find", "ls"];
const FULL_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];

type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
const VALID_THINKING: readonly string[] = ["off", "minimal", "low", "medium", "high", "xhigh"];

// ---- Tipos ----

interface TodoItem {
	step: number;
	text: string;
	completed: boolean;
}

type AppMode = "plan" | "build";

interface ModeConfig {
	model: string;        // "provider/id"
	thinking: ThinkingLevel;
}

// ---- Helpers ----

function isAssistantMessage(m: AgentMessage): m is AssistantMessage {
	return m.role === "assistant" && Array.isArray(m.content);
}

function getTextContent(message: AssistantMessage): string {
	return message.content
		.filter((block): block is TextContent => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

function isSafeCommand(command: string): boolean {
	const destructive = [
		/\brm\b/, /\bmv\b/, /\bcp\b/, /\bmkdir\b/, /\btouch\b/,
		/\bchmod\b/, /\bchown\b/, />>/, /\bnpm\s+install\b/, /\byarn\s+add\b/,
		/\bgit\s+(add|commit|push|pull|merge|reset|checkout\s+-b)\b/, /\bsudo\b/,
		/\b(vim?|nano|code)\b/,
	];
	const safe = [
		/^\s*cat\b/, /^\s*head\b/, /^\s*tail\b/, /^\s*grep\b/, /^\s*find\b/,
		/^\s*ls\b/, /^\s*pwd\b/, /^\s*tree\b/, /^\s*echo\b/, /^\s*wc\b/,
		/^\s*git\s+(status|log|diff|show|branch|remote)\b/, /^\s*npm\s+list\b/,
		/^\s*npx\s+tsc\b/, /^\s*npx\s+expo\b/,
	];
	return !destructive.some((p) => p.test(command)) && safe.some((p) => p.test(command));
}

function extractTodos(text: string): TodoItem[] {
	const items: TodoItem[] = [];
	const match = text.match(/\*{0,2}Plan:\*{0,2}\s*\n/i);
	if (!match) return items;

	const section = text.slice(text.indexOf(match[0]) + match[0].length);
	const pattern = /^\s*(\d+)[.)]\s+\*{0,2}([^*\n]+)/gm;
	for (const m of section.matchAll(pattern)) {
		const raw = m[2].trim().replace(/\*{0,2}$/, "").trim();
		if (raw.length > 5) {
			items.push({ step: items.length + 1, text: raw, completed: false });
		}
	}
	return items;
}

function markDone(text: string, items: TodoItem[]): void {
	for (const m of text.matchAll(/\[DONE:(\d+)\]/gi)) {
		const step = Number(m[1]);
		const item = items.find((i) => i.step === step);
		if (item) item.completed = true;
	}
}

function parseModelArg(raw: string): { provider: string; id: string } | null {
	const parts = raw.trim().split("/");
	if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
	return { provider: parts[0], id: parts[1] };
}

function isThinkingLevel(s: string): s is ThinkingLevel {
	return VALID_THINKING.includes(s);
}

// ---- Extensao ----

export default function planModeExtension(pi: ExtensionAPI): void {
	// Estado
	let mode: AppMode = "build";
	let executing = false;
	let todos: TodoItem[] = [];

	let planConfig: ModeConfig = {
		model: "opencode-go/deepseek-v4-pro",
		thinking: "high",
	};
	let buildConfig: ModeConfig = {
		model: "opencode-go/kimi-2.6",
		thinking: "low",
	};

	// Cache do modelo/thinking de build (para restaurar ao sair do plan)
	let previousBuildModel: { provider: string; id: string } | null = null;
	let previousBuildThinking: ThinkingLevel | null = null;

	async function switchModel(to: string, ctx: ExtensionContext): Promise<void> {
		const parsed = parseModelArg(to);
		if (!parsed) {
			ctx.ui.notify(`Modelo invalido: "${to}". Use provider/id`, "error");
			return;
		}
		const model = ctx.modelRegistry.find(parsed.provider, parsed.id);
		if (!model) {
			ctx.ui.notify(`Modelo nao encontrado: ${to}`, "error");
			return;
		}
		const ok = await pi.setModel(model);
		if (!ok) {
			ctx.ui.notify(`Sem API key para: ${to}`, "error");
		}
	}

	function switchThinking(level: ThinkingLevel): void {
		pi.setThinkingLevel(level);
	}

	function updateStatus(ctx: ExtensionContext): void {
		const theme = ctx.ui.theme;

		if (mode === "plan" && executing && todos.length > 0) {
			const done = todos.filter((t) => t.completed).length;
			ctx.ui.setStatus("plan", theme.fg("accent", `📋 ${done}/${todos.length}`));
			const lines = todos.map((t) =>
				t.completed
					? theme.fg("success", "☑ ") + theme.fg("muted", theme.strikethrough(t.text))
					: `${theme.fg("muted", "☐ ")}${t.text}`,
			);
			ctx.ui.setWidget("plan-todos", lines);
		} else if (mode === "plan") {
			ctx.ui.setStatus("plan", theme.fg("warning", "⏸ plan"));
			ctx.ui.setWidget("plan-todos", undefined);
		} else if (mode === "build" && executing && todos.length > 0) {
			const done = todos.filter((t) => t.completed).length;
			ctx.ui.setStatus("plan", theme.fg("accent", `🔨 ${done}/${todos.length}`));
			const lines = todos.map((t) =>
				t.completed
					? theme.fg("success", "☑ ") + theme.fg("muted", theme.strikethrough(t.text))
					: `${theme.fg("muted", "☐ ")}${t.text}`,
			);
			ctx.ui.setWidget("plan-todos", lines);
		} else if (mode === "build") {
			ctx.ui.setStatus("plan", undefined);
			ctx.ui.setWidget("plan-todos", undefined);
		}
	}

	async function setMode(newMode: AppMode, ctx: ExtensionContext): Promise<void> {
		if (mode === newMode) {
			ctx.ui.notify(
				mode === "plan" ? "Ja esta em plan mode." : "Ja esta em build mode.",
				"info",
			);
			return;
		}

		mode = newMode;

		if (newMode === "plan") {
			// Salva modelo/thinking atual para restaurar depois
			if (ctx.model) {
				previousBuildModel = {
					provider: ctx.model.provider,
					id: ctx.model.id,
				};
			}
			previousBuildThinking = pi.getThinkingLevel() as ThinkingLevel;

			pi.setActiveTools(PLAN_MODE_TOOLS);
			await switchModel(planConfig.model, ctx);
			switchThinking(planConfig.thinking);
			ctx.ui.notify(
				`✅ Plan mode | ${planConfig.model} | think: ${planConfig.thinking}`,
			);
		} else {
			executing = false;
			todos = [];
			pi.setActiveTools(FULL_TOOLS);

			const restoreModel = previousBuildModel
				? `${previousBuildModel.provider}/${previousBuildModel.id}`
				: buildConfig.model;
			const restoreThinking = previousBuildThinking ?? buildConfig.thinking;

			await switchModel(restoreModel, ctx);
			switchThinking(restoreThinking);
			previousBuildModel = null;
			previousBuildThinking = null;

			ctx.ui.notify(
				`🔨 Build mode | ${restoreModel} | think: ${restoreThinking}`,
			);
		}

		updateStatus(ctx);
	}

	async function toggle(ctx: ExtensionContext): Promise<void> {
		await setMode(mode === "plan" ? "build" : "plan", ctx);
	}

	// ---- Comandos ----

	pi.registerCommand("plan", {
		description: "Ativa plan mode, configura modelo ou thinking",
		handler: async (args, ctx) => {
			const arg = args.trim();

			// /plan model <provider/id>
			if (arg.startsWith("model ")) {
				const modelArg = arg.slice("model ".length).trim();
				if (!parseModelArg(modelArg)) {
					ctx.ui.notify("Formato: /plan model provider/id", "error");
					return;
				}
				planConfig.model = modelArg;
				ctx.ui.notify(`Plan model → ${modelArg}`, "success");
				if (mode === "plan") await switchModel(planConfig.model, ctx);
				return;
			}

			// /plan think <level>
			if (arg.startsWith("think ")) {
				const level = arg.slice("think ".length).trim();
				if (!isThinkingLevel(level)) {
					ctx.ui.notify(
						`Nivel invalido. Use: ${VALID_THINKING.join(" | ")}`,
						"error",
					);
					return;
				}
				planConfig.thinking = level;
				ctx.ui.notify(`Plan thinking → ${level}`, "success");
				if (mode === "plan") switchThinking(level);
				return;
			}

			// /plan (sem args) — ativa plan mode
			await setMode("plan", ctx);
		},
	});

	pi.registerCommand("build", {
		description: "Ativa build mode, configura modelo ou thinking",
		handler: async (args, ctx) => {
			const arg = args.trim();

			// /build model <provider/id>
			if (arg.startsWith("model ")) {
				const modelArg = arg.slice("model ".length).trim();
				if (!parseModelArg(modelArg)) {
					ctx.ui.notify("Formato: /build model provider/id", "error");
					return;
				}
				buildConfig.model = modelArg;
				ctx.ui.notify(`Build model → ${modelArg}`, "success");
				if (mode === "build") await switchModel(buildConfig.model, ctx);
				return;
			}

			// /build think <level>
			if (arg.startsWith("think ")) {
				const level = arg.slice("think ".length).trim();
				if (!isThinkingLevel(level)) {
					ctx.ui.notify(
						`Nivel invalido. Use: ${VALID_THINKING.join(" | ")}`,
						"error",
					);
					return;
				}
				buildConfig.thinking = level;
				ctx.ui.notify(`Build thinking → ${level}`, "success");
				if (mode === "build") switchThinking(level);
				return;
			}

			// /build (sem args) — ativa build mode
			await setMode("build", ctx);
		},
	});

	pi.registerCommand("mode", {
		description: "Mostra configuracao dos modos",
		handler: async (_args, ctx) => {
			const currentModel = ctx.model
				? `${ctx.model.provider}/${ctx.model.id}`
				: "desconhecido";
			const currentThinking = pi.getThinkingLevel();

			const lines = [
				`Modo:     ${mode === "plan" ? "⏸ Plan" : "🔨 Build"}`,
				`Modelo:   ${currentModel}`,
				`Thinking: ${currentThinking}`,
				``,
				`--- Config ---`,
				`Plan:  ${planConfig.model} | think: ${planConfig.thinking}`,
				`Build: ${buildConfig.model} | think: ${buildConfig.thinking}`,
				``,
				`--- Comandos ---`,
				`/plan                  → ativa plan mode`,
				`/build                 → ativa build mode`,
				`/plan model prov/id    → define modelo do plan`,
				`/plan think off..xhigh → define thinking do plan`,
				`/build model prov/id   → define modelo do build`,
				`/build think off..xhigh→ define thinking do build`,
				`Ctrl+Alt+P             → toggle plan/build`,
				`Ctrl+Alt+B             → build mode direto`,
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	pi.registerCommand("todos", {
		description: "Mostra progresso do plano atual",
		handler: async (_args, ctx) => {
			if (todos.length === 0) {
				ctx.ui.notify("Nenhum plano ativo. Use /plan para criar um.", "info");
				return;
			}
			const list = todos
				.map((t) => `${t.step}. ${t.completed ? "✅" : "⬜"} ${t.text}`)
				.join("\n");
			ctx.ui.notify(`📋 Progresso:\n${list}`, "info");
		},
	});

	// ---- Atalhos ----

	pi.registerShortcut(Key.ctrlAlt("p"), {
		description: "Toggle plan/build mode",
		handler: async (ctx) => toggle(ctx),
	});

	pi.registerShortcut(Key.ctrlAlt("b"), {
		description: "Ativa build mode",
		handler: async (ctx) => setMode("build", ctx),
	});

	// ---- Bloqueio de comandos destrutivos ----

	pi.on("tool_call", async (event) => {
		if (mode !== "plan" || event.toolName !== "bash") return;
		const cmd = event.input.command as string;
		if (!isSafeCommand(cmd)) {
			return {
				block: true,
				reason: `🛡️ Plan mode: comando bloqueado. Use /build para sair.\nComando: ${cmd}`,
			};
		}
	});

	// ---- Injeta contexto do modo ----

	pi.on("before_agent_start", async () => {
		if (mode === "plan") {
			return {
				message: {
					customType: "plan-mode-context",
					content: `[PLAN MODE ATIVO]
Voce esta no plan mode — modo somente leitura para analise segura.

Restricoes:
- Use apenas: read, bash (comandos seguros), grep, find, ls
- NAO use: edit, write
- NAO execute comandos destrutivos

Crie um plano numerado no formato:

Plan:
1. Primeiro passo
2. Segundo passo
3. Terceiro passo

NAO faca mudancas — apenas descreva o que faria.`,
					display: false,
				},
			};
		}

		if (mode === "build" && executing && todos.length > 0) {
			const remaining = todos.filter((t) => !t.completed);
			const list = remaining.map((t) => `${t.step}. ${t.text}`).join("\n");
			return {
				message: {
					customType: "plan-execution-context",
					content: `[EXECUTANDO PLANO — BUILD MODE]

Passos restantes:
${list}

Execute cada passo em ordem.
Apos completar um passo, inclua [DONE:n] na resposta.`,
					display: false,
				},
			};
		}
	});

	// ---- Rastreia progresso ----

	pi.on("turn_end", async (event, ctx) => {
		if (!executing || todos.length === 0) return;
		if (!isAssistantMessage(event.message)) return;
		const text = getTextContent(event.message);
		markDone(text, todos);
		updateStatus(ctx);
	});

	// ---- Pos-agente: extrai plano, pergunta o que fazer ----

	pi.on("agent_end", async (event, ctx) => {
		if (!ctx.hasUI) return;

		// Plano concluido
		if (executing && todos.length > 0 && todos.every((t) => t.completed)) {
			const list = todos.map((t) => `~~${t.text}~~`).join("\n");
			pi.sendMessage(
				{
					customType: "plan-complete",
					content: `**Plano concluido!** ✅\n\n${list}`,
					display: true,
				},
				{ triggerTurn: false },
			);
			executing = false;
			todos = [];
			pi.setActiveTools(FULL_TOOLS);
			updateStatus(ctx);
			return;
		}

		if (mode !== "plan") return;

		// Extrai plano da ultima mensagem
		const lastAssistant = [...event.messages].reverse().find(isAssistantMessage);
		if (lastAssistant) {
			const extracted = extractTodos(getTextContent(lastAssistant));
			if (extracted.length > 0) todos = extracted;
		}

		// Mostra passos
		if (todos.length > 0) {
			const todoText = todos.map((t, i) => `${i + 1}. ⬜ ${t.text}`).join("\n");
			pi.sendMessage(
				{
					customType: "plan-todo-list",
					content: `**Passos do Plano (${todos.length}):**\n\n${todoText}`,
					display: true,
				},
				{ triggerTurn: false },
			);
		}

		const choice = await ctx.ui.select("Plan mode — o que fazer?", [
			todos.length > 0 ? "Executar o plano (com progresso)" : "Executar o plano",
			"Permanecer no plan mode",
			"Refinar o plano",
		]);

		if (choice?.startsWith("Executar")) {
			mode = "build";
			executing = todos.length > 0;
			pi.setActiveTools(FULL_TOOLS);

			const restoreModel = previousBuildModel
				? `${previousBuildModel.provider}/${previousBuildModel.id}`
				: buildConfig.model;
			const restoreThinking = previousBuildThinking ?? buildConfig.thinking;

			await switchModel(restoreModel, ctx);
			switchThinking(restoreThinking);
			previousBuildModel = null;
			previousBuildThinking = null;

			updateStatus(ctx);

			const msg = todos.length > 0
				? `Execute o plano em build mode. Comece com: ${todos[0].text}`
				: "Execute o plano que voce acabou de criar.";
			pi.sendMessage(
				{
					customType: "plan-execute",
					content: msg,
					display: true,
				},
				{ triggerTurn: true },
			);
		} else if (choice === "Refinar o plano") {
			const refinement = await ctx.ui.editor("Refine o plano:", "");
			if (refinement?.trim()) pi.sendUserMessage(refinement.trim());
		}
	});
}

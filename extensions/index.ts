/**
 * Prompt Translate Extension for Pi Coding Agent
 *
 * Intercepts user input before it reaches the agent. When enabled, every prompt
 * is translated to the configured target language using the active LLM model,
 * then the translated text is sent as the user message.
 *
 * Features:
 * - Toggle on/off via /translate-toggle
 * - Set target language via /translate-lang <language>
 * - Check status via /translate-status
 * - Lightweight: uses a single-turn LLM call with minimal token usage
 */

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import {
  completeSimple,
  type ImageContent,
  type SimpleStreamOptions,
} from "@mariozechner/pi-ai";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// ------------------------------------------------------------------------------
// State
// ------------------------------------------------------------------------------

interface ExtensionState {
  enabled: boolean;
  targetLang: string;
}

const DEFAULT_STATE: ExtensionState = {
  enabled: false,
  targetLang: "English",
};

const STATE_PATH = join(dirname(fileURLToPath(import.meta.url)), "state.json");

function loadState(): ExtensionState {
  if (!existsSync(STATE_PATH)) {
    return { ...DEFAULT_STATE };
  }
  try {
    const raw = readFileSync(STATE_PATH, "utf-8");
    const parsed = JSON.parse(raw) as Partial<ExtensionState>;
    return {
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : DEFAULT_STATE.enabled,
      targetLang: typeof parsed.targetLang === "string" && parsed.targetLang.trim().length > 0
        ? parsed.targetLang.trim()
        : DEFAULT_STATE.targetLang,
    };
  } catch {
    return { ...DEFAULT_STATE };
  }
}

function saveState(state: ExtensionState): void {
  try {
    writeFileSync(STATE_PATH, JSON.stringify(state, null, 2) + "\n", "utf-8");
  } catch {
    // Silently fail if state cannot be persisted
  }
}

// ------------------------------------------------------------------------------
// Translation
// ------------------------------------------------------------------------------

async function translateText(
  text: string,
  targetLang: string,
  model: NonNullable<Parameters<typeof completeSimple>[0]>,
  streamOptions?: SimpleStreamOptions,
): Promise<string> {
  const context = {
    systemPrompt:
      `Translate the following user message to ${targetLang}. ` +
      `Preserve all code blocks, file paths, variable names, technical terms, and concepts exactly. ` +
      `Only translate natural language portions. ` +
      `Do NOT add explanations, thinking, or commentary. ` +
      `Output ONLY the translated text.`,
    messages: [
      {
        role: "user" as const,
        content: text,
        timestamp: Date.now(),
      },
    ],
  };

  const response = await completeSimple(model, context, {
    reasoning: "minimal",
    ...streamOptions,
  });

  if (response.errorMessage) {
    throw new Error(response.errorMessage);
  }

  let translated = "";
  for (const item of response.content) {
    if (item.type === "text") {
      translated += item.text;
    }
  }

  const trimmed = translated.trim();
  return trimmed.length > 0 ? trimmed : text;
}

// ------------------------------------------------------------------------------
// Extension Factory
// ------------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
  const state = loadState();

  // Notify on session start
  pi.on("session_start", async (_event, ctx) => {
    if (state.enabled) {
      ctx.ui.notify(
        `Prompt translate: ON -> ${state.targetLang}`,
        "info",
      );
    }
  });

  // Intercept user input
  pi.on("input", async (event, ctx) => {
    // Skip messages injected by this extension to avoid loops
    if (event.source === "extension") {
      return { action: "continue" };
    }

    if (!state.enabled) {
      return { action: "continue" };
    }

    const model = ctx.model;
    if (!model) {
      ctx.ui.notify("Prompt translate: no model selected, skipping", "warning");
      return { action: "continue" };
    }

    ctx.ui.notify(`Translating to ${state.targetLang}...`, "info");

    try {
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      if (!auth.ok) {
        ctx.ui.notify(
          `Translation skipped: ${auth.error}. Add an API key for this model in Pi settings or ` +
            `set the environment variable.`,
          "warning",
        );
        return { action: "continue" };
      }

      const streamOptions: SimpleStreamOptions = {};
      if (auth.apiKey !== undefined) {
        streamOptions.apiKey = auth.apiKey;
      }
      if (auth.headers) {
        streamOptions.headers = auth.headers;
      }

      const translated = await translateText(
        event.text,
        state.targetLang,
        model,
        streamOptions,
      );

      const content: ({ type: "text"; text: string } | ImageContent)[] = [
        { type: "text", text: translated },
      ];
      if (event.images && event.images.length > 0) {
        content.push(...event.images);
      }

      pi.sendUserMessage(content);
      return { action: "handled" };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const hint =
        message.includes("No API key")
          ? " Add an API key in Pi settings or via an environment variable."
          : "";
      ctx.ui.notify(`Translation failed: ${message}${hint}`, "error");
      return { action: "continue" };
    }
  });

  // Commands
  pi.registerCommand("translate-toggle", {
    description: "Toggle prompt translation on/off",
    handler: async (_args, ctx) => {
      state.enabled = !state.enabled;
      saveState(state);
      ctx.ui.notify(
        `Prompt translate: ${state.enabled ? "ON" : "OFF"}`,
        "info",
      );
    },
  });

  pi.registerCommand("translate-lang", {
    description: "Set target translation language (e.g. English, French)",
    handler: async (args, ctx) => {
      const lang = args.trim();
      if (!lang) {
        ctx.ui.notify(
          `Target: ${state.targetLang}. Usage: /translate-lang <language>`,
          "warning",
        );
        return;
      }
      state.targetLang = lang;
      saveState(state);
      ctx.ui.notify(`Target language: ${lang}`, "info");
    },
  });

  pi.registerCommand("translate-status", {
    description: "Show prompt translation status",
    handler: async (_args, ctx) => {
      ctx.ui.notify(
        `Translate: ${state.enabled ? "ON" : "OFF"} | Target: ${state.targetLang}`,
        "info",
      );
    },
  });
}


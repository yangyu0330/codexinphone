import fs from "node:fs/promises";
import path from "node:path";
import { config } from "../config.js";

const allowedEnvName = /^(OPENAI_API_KEY|ANTHROPIC_API_KEY|GOOGLE_API_KEY|GOOGLE_GENERATIVE_AI_API_KEY|MISTRAL_API_KEY|GROQ_API_KEY|OPENROUTER_API_KEY|PERPLEXITY_API_KEY|CODEX_MODEL|AI_[A-Z0-9_]+)$/;
const allowedProfileName = /^[a-zA-Z0-9_.-]+$/;

export type EnvProfile = {
  name: string;
  env: Record<string, string>;
  secretValues: string[];
};

export async function listEnvProfileNames(): Promise<string[]> {
  const dir = path.join(config.dataDir, "env-profiles");
  const entries = await readProfileDir(dir);

  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => path.basename(entry.name, ".json"))
    .filter((name) => name !== "default" && allowedProfileName.test(name))
    .sort((left, right) => left.localeCompare(right));
}

async function readProfileDir(dir: string) {
  try {
    return await fs.readdir(dir, { withFileTypes: true, encoding: "utf8" });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

export async function loadEnvProfile(name: string | undefined): Promise<EnvProfile | undefined> {
  if (!name || name === "default") {
    return undefined;
  }

  if (!allowedProfileName.test(name)) {
    throw new Error("환경 프로필 이름이 올바르지 않습니다.");
  }

  const filePath = path.join(config.dataDir, "env-profiles", `${name}.json`);
  const raw = await fs.readFile(filePath, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("환경 프로필은 JSON 객체여야 합니다.");
  }

  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!allowedEnvName.test(key)) {
      throw new Error(`환경 프로필 키 ${key}는 허용되지 않습니다.`);
    }
    if (typeof value !== "string") {
      throw new Error(`환경 프로필 ${key} 값은 문자열이어야 합니다.`);
    }
    env[key] = value;
  }

  return {
    name,
    env,
    secretValues: Object.values(env).filter((value) => value.length >= 8)
  };
}

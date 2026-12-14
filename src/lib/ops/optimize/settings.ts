import { prisma } from "@/lib/prisma";

export const OPTIMIZE_MODES = ["shadow", "approval", "auto"] as const;
export type OptimizeMode = (typeof OPTIMIZE_MODES)[number];

export const MODE_LABEL: Record<OptimizeMode, string> = {
  shadow: "シャドー(案を記録するだけ)",
  approval: "承認制(承認した案だけ変更)",
  auto: "自動(上限の範囲で自動変更)",
};

export const MIN_WEEKLY_CAP = 1;
export const MAX_WEEKLY_CAP = 10;

export interface OptimizeSettings {
  paused: boolean;
  mode: OptimizeMode;
  weeklyCap: number;
  shadowStartedAt: Date;
}

export function isOptimizeMode(value: unknown): value is OptimizeMode {
  return typeof value === "string" && (OPTIMIZE_MODES as readonly string[]).includes(value);
}

/** 設定を読む(行が無ければ、シャドーモードの初期値で作る。最初に読んだ日が、シャドーモードの開始日になる)。 */
export async function loadOptimizeSettings(): Promise<OptimizeSettings> {
  const row = await prisma.opsSetting.upsert({ where: { id: "default" }, update: {}, create: { id: "default" } });
  return { paused: row.paused, mode: isOptimizeMode(row.optimizeMode) ? row.optimizeMode : "shadow", weeklyCap: row.weeklyCap, shadowStartedAt: row.shadowStartedAt };
}

export async function updateOptimizeSettings(input: { mode?: OptimizeMode; weeklyCap?: number }): Promise<OptimizeSettings> {
  const data: { optimizeMode?: string; weeklyCap?: number } = {};
  if (input.mode !== undefined) {
    if (!isOptimizeMode(input.mode)) throw new Error("動作の指定が正しくありません。");
    data.optimizeMode = input.mode;
  }
  if (input.weeklyCap !== undefined) {
    if (!Number.isInteger(input.weeklyCap) || input.weeklyCap < MIN_WEEKLY_CAP || input.weeklyCap > MAX_WEEKLY_CAP) {
      throw new Error(`1週間の上限は、${MIN_WEEKLY_CAP}〜${MAX_WEEKLY_CAP}で指定してください。`);
    }
    data.weeklyCap = input.weeklyCap;
  }
  await prisma.opsSetting.upsert({ where: { id: "default" }, update: data, create: { id: "default", ...data } });
  return loadOptimizeSettings();
}

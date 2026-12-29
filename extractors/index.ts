import { rakutenOrderConfirmation } from "./rakuten-order-confirmation.ts";
import type { Extractor } from "./types.ts";

const ALL: readonly Extractor[] = [rakutenOrderConfirmation];

/** 名前と版が両方一致する取り出し器だけを返す（版がずれたら承認し直し） */
export function findExtractor(name: string, version: number): Extractor | null {
  return ALL.find((e) => e.name === name && e.version === version) ?? null;
}

export type { Extractor };

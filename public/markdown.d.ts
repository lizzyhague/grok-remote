import type { PublicDeliveryResult } from "../src/deliveries/prepare.ts";

export function parseDeliveryHref(href: string): string | null;
export function findDeliveryLinks(source: string): { href: string; path: string }[];
export function renderMarkdown(source: string, ownerDocument?: Document, options?: { deliveries?: readonly PublicDeliveryResult[]; pendingDeliveries?: boolean }): HTMLDivElement;

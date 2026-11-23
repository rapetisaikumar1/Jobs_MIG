import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/**
 * Removes control characters (keeping tab, newline and carriage return). PostgreSQL rejects NUL
 * (\u0000) in text, so user input must never reach a query with one in it.
 */
export function stripControlChars(value: string): string {
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}

/** Cuts text to a length without leaving half an emoji (the database rejects one). */
export function cutText(value: string, max: number): string {
  return value.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "").slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
}

/**
 * Text for a case-insensitive database match. Prisma passes "contains" / "equals" to ILIKE without
 * escaping, so "%" and "_" would match anything.
 */
export function likeText(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

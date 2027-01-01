// SPDX-License-Identifier: GPL-3.0-or-later

// A stand-in for the server's expressions: the part of the language the tests and the mock app
// use, with the server's way of saying what is wrong. The server's docs define the language.
import type { components } from "@/api/schema.gen";

type Entry = components["schemas"]["LibraryEntry"];
type Value = string | number | boolean | string[];
type Test = (entry: Entry, now: number) => Value;

export class ExpressionError extends Error {
  constructor(
    message: string,
    readonly position?: number,
  ) {
    super(message);
  }
}

const DAY_MS = 86_400_000;
const within = (at: string | undefined, days: number, now: number) =>
  at !== undefined && Date.parse(at) >= now - days * DAY_MS;

const FIELDS: Record<string, (e: Entry) => Value> = {
  title: (e) => e.work.title,
  type: (e) => e.work.type ?? "unknown",
  status: (e) => e.work.status ?? "unknown",
  content_rating: (e) => e.work.content_rating ?? "unknown",
  year: (e) => e.work.year ?? 0,
  chapters: (e) => e.chapters,
  unread: (e) => e.unread,
  new_chapters: (e) => e.new_chapters,
  bookmarks: (e) => e.bookmarks,
  downloaded: (e) => e.downloaded,
  attached_sources: () => 1,
  started: (e) => e.started,
  auto_download: (e) => e.auto_download,
};

const DATES: Record<string, (e: Entry) => string | undefined> = {
  read_within: (e) => e.last_read_at,
  updated_within: (e) => e.last_updated_at,
  released_within: (e) => e.latest_chapter_at,
  added_within: (e) => e.added_at,
};

interface Token {
  text: string;
  at: number;
}

function tokens(source: string): Token[] {
  const found: Token[] = [];
  const pattern = /\s+|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\d+(?:\.\d+)?|\w+|&&|\|\||[=!<>]=|[()!<>=,[\]]/y;
  while (pattern.lastIndex < source.length) {
    const at = pattern.lastIndex;
    const match = pattern.exec(source);
    if (!match) throw new ExpressionError(`unexpected ${source[at]}`, at + 1);
    if (match[0].trim()) found.push({ text: match[0], at: at + 1 });
  }
  return found;
}

/** Compiles an expression, or throws an ExpressionError. */
export function compile(source: string): (entry: Entry, now?: number) => boolean {
  if ([...source].length > 500) throw new ExpressionError("is longer than 500 characters");
  const list = tokens(source);
  let next = 0;
  const end = source.length + 1;
  const peek = () => list[next]?.text;
  const take = () => list[next++] ?? { text: "", at: end };
  const expect = (text: string) => {
    const token = take();
    if (token.text !== text) throw new ExpressionError(`a bracket isn't closed: ${text} is missing`, token.at);
  };

  const either = (): Test => {
    let left = both();
    while (peek() === "||" || peek() === "or") {
      take();
      const [a, b] = [left, both()];
      left = (e, now) => Boolean(a(e, now)) || Boolean(b(e, now));
    }
    return left;
  };
  const both = (): Test => {
    let left = negated();
    while (peek() === "&&" || peek() === "and") {
      take();
      const [a, b] = [left, negated()];
      left = (e, now) => Boolean(a(e, now)) && Boolean(b(e, now));
    }
    return left;
  };
  const negated = (): Test => {
    if (peek() !== "!" && peek() !== "not") return compared();
    take();
    const value = negated();
    return (e, now) => !value(e, now);
  };
  const compared = (): Test => {
    const left = operand();
    const operator = peek() ?? "";
    if (operator === "=") throw new ExpressionError("use == to compare", take().at);
    if (!["==", "!=", "<", "<=", ">", ">=", "in", "contains"].includes(operator)) return left;
    take();
    const right = operand();
    return (e, now) => {
      const [a, b] = [left(e, now), right(e, now)];
      if (operator === "==") return a === b;
      if (operator === "!=") return a !== b;
      if (operator === "in") return (b as string[]).includes(a as string);
      if (operator === "contains") return String(a).includes(String(b));
      if (operator === "<") return a < b;
      if (operator === "<=") return a <= b;
      return operator === ">" ? a > b : a >= b;
    };
  };
  const operand = (): Test => {
    const { text, at } = take();
    if (text === "(") {
      const inner = either();
      expect(")");
      return inner;
    }
    if (text === "[") {
      const values: string[] = [];
      while (peek() !== undefined && peek() !== "]") {
        const item = take().text;
        if (item !== ",") values.push(item.slice(1, -1));
      }
      expect("]");
      return () => values;
    }
    if (/^["']/.test(text)) return () => text.slice(1, -1);
    if (/^\d/.test(text)) return () => Number(text);
    if (text === "true" || text === "false") return () => text === "true";
    if (text === "lower" || Object.hasOwn(DATES, text)) {
      expect("(");
      const argument = either();
      expect(")");
      const date = DATES[text];
      if (!date) return (e, now) => String(argument(e, now)).toLowerCase();
      return (e, now) => within(date(e), Number(argument(e, now)), now);
    }
    const field = Object.hasOwn(FIELDS, text) ? FIELDS[text] : undefined;
    if (field) return field;
    if (!text) throw new ExpressionError("something is missing at the end", at);
    const close = Object.keys(FIELDS).find((name) => name.startsWith(text.slice(0, 3)));
    throw new ExpressionError(`unknown name ${text}${close ? `; did you mean ${close}?` : ""}`, at);
  };

  const test = either();
  const rest = list[next];
  if (rest) throw new ExpressionError(`unexpected ${rest.text}`, rest.at);
  return (entry, now = Date.now()) => Boolean(test(entry, now));
}

/** The server's answer for an expression it can't use. */
export function expressionRefused(field: string, error: ExpressionError): Response {
  const { message, position } = error;
  return new Response(
    JSON.stringify({
      type: "about:blank",
      title: "Invalid request",
      status: 400,
      code: "invalid_request",
      detail: `${field}: ${message}`,
      errors: [{ field, message, ...(position ? { position } : {}) }],
    }),
    { status: 400, headers: { "Content-Type": "application/problem+json" } },
  );
}

/** What is wrong with an expression; undefined when nothing is. */
export function expressionFault(source: unknown): ExpressionError | undefined {
  try {
    compile(String(source));
  } catch (error) {
    if (error instanceof ExpressionError) return error;
    throw error;
  }
  return undefined;
}

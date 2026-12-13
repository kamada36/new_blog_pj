"use client";

import { useRef, useState } from "react";
import { askChatAction, runChatActionAction } from "./actions";

interface Card {
  label: string;
  action: unknown;
  state: "ready" | "running" | "done" | "failed";
  result?: string;
}

interface Message {
  role: "user" | "assistant";
  text: string;
  cards?: Card[];
  notes?: string[];
  error?: boolean;
}

const SUGGESTIONS = [
  "先週(直近28日)と比べて、検索クリックが減った記事は?",
  "惜しいクエリから、次に手を入れるべき記事を3つ教えて",
  "承認待ちの案を、ひと言ずつ要約して",
  "SNSで反応が良かった投稿と、その記事のアクセスは?",
];

const BUTTON = "rounded-full border border-border px-3 py-1 text-xs font-semibold hover:border-accent hover:text-accent-dark disabled:opacity-50";

export function ChatPanel() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [pending, setPending] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);

  function scrollDown() {
    setTimeout(() => bottom.current?.scrollIntoView({ behavior: "smooth", block: "end" }), 50);
  }

  async function send(text: string) {
    const question = text.trim();
    if (!question || pending) return;
    const history = messages.filter((m) => !m.error).map((m) => ({ role: m.role, text: m.text }));
    setMessages((prev) => [...prev, { role: "user", text: question }]);
    setInput("");
    setPending(true);
    scrollDown();
    try {
      const reply = await askChatAction({ question, history });
      setMessages((prev) => [
        ...prev,
        reply.ok
          ? { role: "assistant", text: reply.answer, cards: reply.cards.map((c) => ({ label: c.label, action: c.action, state: "ready" as const })), notes: reply.notes }
          : { role: "assistant", text: reply.error, error: true },
      ]);
    } catch {
      setMessages((prev) => [...prev, { role: "assistant", text: "答えを取得できませんでした。もう一度お試しください。", error: true }]);
    } finally {
      setPending(false);
      scrollDown();
    }
  }

  function patchCard(messageIndex: number, cardIndex: number, patch: Partial<Card>) {
    setMessages((prev) => prev.map((m, i) => (i !== messageIndex ? m : { ...m, cards: m.cards?.map((c, j) => (j === cardIndex ? { ...c, ...patch } : c)) })));
  }

  async function runCard(messageIndex: number, cardIndex: number) {
    const card = messages[messageIndex]?.cards?.[cardIndex];
    if (!card || card.state === "running") return;
    if (!window.confirm(`次の操作を実行します。よろしいですか?\n\n${card.label}`)) return;
    patchCard(messageIndex, cardIndex, { state: "running" });
    try {
      const result = await runChatActionAction({ action: card.action });
      patchCard(messageIndex, cardIndex, result.ok ? { state: "done", result: result.message } : { state: "failed", result: result.error });
    } catch {
      patchCard(messageIndex, cardIndex, { state: "failed", result: "実行できませんでした。もう一度お試しください。" });
    }
    scrollDown();
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="min-h-[320px] rounded-2xl border border-border bg-surface p-4">
        {messages.length === 0 ? (
          <div>
            <p className="text-xs text-foreground-muted">例えば、次のように聞けます。</p>
            <div className="mt-2 flex flex-wrap gap-2">
              {SUGGESTIONS.map((s) => (
                <button key={s} type="button" className={BUTTON} onClick={() => send(s)} disabled={pending}>
                  {s}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <ul className="flex flex-col gap-3">
            {messages.map((m, i) => (
              <li key={i} className={m.role === "user" ? "self-end" : ""}>
                <div className={`max-w-[48rem] whitespace-pre-wrap rounded-2xl px-4 py-2 text-sm ${m.role === "user" ? "bg-accent-soft text-accent-dark" : m.error ? "bg-red-50 text-red-700" : "bg-background"}`}>{m.text}</div>
                {m.notes?.map((n, k) => (
                  <p key={k} className="mt-1 text-[11px] text-foreground-muted">
                    ※ {n}
                  </p>
                ))}
                {m.cards?.map((c, j) => (
                  <div key={j} className="mt-2 flex flex-wrap items-center gap-2 rounded-xl border border-border px-3 py-2 text-xs">
                    <span className="font-semibold">提案された操作:</span>
                    <span>{c.label}</span>
                    {c.state === "ready" && (
                      <button type="button" className={BUTTON} onClick={() => runCard(i, j)}>
                        実行する
                      </button>
                    )}
                    {c.state === "running" && <span className="text-foreground-muted">実行中…(案づくりは、数十秒かかることがあります)</span>}
                    {c.state === "done" && <span className="font-semibold text-green-700">✓ {c.result}</span>}
                    {c.state === "failed" && <span className="font-semibold text-red-600">{c.result}</span>}
                  </div>
                ))}
              </li>
            ))}
            {pending && <li className="text-xs text-foreground-muted">考えています…</li>}
          </ul>
        )}
        <div ref={bottom} />
      </div>
      <form
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void send(input);
        }}
      >
        <textarea
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send(input);
            }
          }}
          maxLength={600}
          rows={3}
          disabled={pending}
          placeholder="質問や依頼を入力(Ctrl+Enterで送信)"
          className="w-full rounded-xl border border-border bg-surface px-3 py-2 text-sm"
        />
        <div className="flex items-center justify-between">
          <span className="text-[11px] text-foreground-muted">{input.length} / 600</span>
          <button type="submit" disabled={pending || !input.trim()} className="rounded-full bg-accent px-5 py-2 text-sm font-semibold text-accent-contrast hover:bg-accent-dark disabled:opacity-50">
            送信
          </button>
        </div>
      </form>
    </div>
  );
}

/**
 * X Writer — one personal X post from an XSocialPlan.
 * Production path prefers LLM. synthesize is offline/test-only — not a publish fallback.
 */

import type { LLMProvider } from "../adapters/types.js";
import type { XSocialPlan } from "./social-plan.js";
import { detectXAdultExpressions } from "./x-social-content-policy.js";

/** Lower temperature for X social — reduces run-to-run PASS/FAIL oscillation. */
export const X_SOCIAL_LLM_TEMPERATURE = 0.2;

/** Writer prompt id. Bumping this allows a new X copy generation for the same product. */
export const X_SOCIAL_WRITER_PROMPT_VERSION = "v3";

export const X_SOCIAL_WRITER_SYSTEM = [
  // 2026-12-08: X now introduces the work's WordPress review, linked in the reply ("PR 詳しいレビューはこちら").
  // The user chose a post that cuts one scene from the story, like a trailer, over a personal one-line reaction.
  "オトナセレクトのレビュー記事をXで紹介する投稿を1つ書く。記事へのリンクは、この投稿への返信に付く。",
  "投稿は記事の予告にする。記事の本文から場面を一つ選び、誰が、どこで、何をされて（して）いて、どんな気持ちでいるかを、物語の地の文で短く切り取る。",
  "何が起きている場面かが一読で分かるように、記事にある場所、相手、行為を具体的に書く。雰囲気や心の揺れだけの文にしない。",
  // 2026-12-08: a compilation's article lists many works; one story cut from it read as a photo caption.
  "WORK_KIND が「ベスト／総集編」なら、一つの物語にしない。記事にある収録内容（何本、何時間、どんな役柄や場所）から2〜3個を短く並べて、誰のどんな場面が詰まった総集編かが分かる予告にする。画像やカメラの説明にしない。",
  "短い文を2〜3つ重ねる。最後の文は彼女の行為か、記事にある台詞で終える。空気、静けさ、指先の動きが広がる、のような情景や比喩で締めない。",
  "例の形: 「すぐ隣に人がいるのに、声だけは漏らせない。体育館の端で、教室で、スーパーの棚の前で。高嶺の花の河北彩花が、触れてくる手に必死で吐息を噛み殺す。」 この作品の言葉や場面は使わず、形だけを参考にする。",
  "感想、評価、作品の解説、紹介文、おすすめにしない。見た、見てみた、のように見た人として書かない。",
  "場面の途中で止める。続きが気になる、詳しくは記事で、のような締めの一文は付けない。",
  "作品をけなさない。印象的、新鮮、魅力的、のような評価語は使わない。体液や体の部位の生々しい描写は書かない。",
  "作品の具体的な事実は、渡された記事と公式情報だけを使う。言い換えても意味を変えない（デビュー作で共演した男優、と書いてあるなら、この作品はデビュー作ではない）。",
  "公式説明文を切り取って貼らない。正式タイトルは入れなくてよい。出演者名で誰の作品かが分かれば足りる。",
  "存在しない出演者、プレイ内容、シーン、シリーズ関係、ランキング、売上、評価は作らない。",
  // 2026-12-08: FANZA renames performers but old product titles keep the former name (河北彩伽 → 河北彩花).
  "出演者名は PERFORMERS の表記で書く。タイトルや説明文の名前と違っていたら、PERFORMERS が今の名前。",
  "刺さる、強すぎる、反則、破壊力、沼る、優勝、神作、圧倒的、没入感、クオリティ高い、見逃せない、要チェック、好きな人にはたまらない、必見、ヤバい、は使わない。似た広告口調も使わない。",
  "絵文字は使わない。ハッシュタグは付けない。URLは付けない。",
  "最大文字数まで埋めない。",
  "Return JSON only: {\"body\":\"...\"}.",
].join(" ");

/**
 * X counts Japanese characters as 2 and allows 280. The root carries no URL,
 * and a little room is kept for the disclosure label when it lands on the root.
 */
export const X_SOCIAL_BODY_MAX_WEIGHTED = 270;

export type SocialWriteResult = {
  body: string;
  sentences: string[];
  mode: "llm" | "editorial_synthesize";
};

function dedupeStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function ensurePeriod(s: string): string {
  const t = s.replace(/[。．]+$/u, "").trim();
  if (!t) return "";
  return /[。！？]$/u.test(t) ? t : `${t}。`;
}

function stripTrailing(s: string): string {
  return s.replace(/[。．！？]+$/u, "").trim();
}

function softNormalize(s: string): string {
  return stripTrailing(s)
    .replace(/ギブアップ\s*NG/giu, "ギブアップなし")
    .replace(/ギブアップNG/giu, "ギブアップなし");
}

const WRITER_REJECT_RE =
  /魅力を感じ|注目が集まり|注目されます|入り込みやすい|雰囲気を引き立て|が出演する作品|見どころとして、|の近作では、|出演作では|という状況設定|状況設定が特徴|として制作されて|登場して|振り返ることが|におすすめ|興味がある方|KMPVRが変わる|制作・著作株式会社|魅力の一作|楽しめる一作|金ヅル|ナメ腐った|生き物の本懐|P活女ども|詳しくはこちら|記事に書いています/u;

function isAdultUnsafe(text: string): boolean {
  return detectXAdultExpressions(text).hit;
}

function isStyleReject(text: string): boolean {
  return WRITER_REJECT_RE.test(text);
}

function isPublishableWriterBody(text: string): boolean {
  if (!text || text.replace(/\s+/g, "").length < 8) return false;
  if (isAdultUnsafe(text)) return false;
  if (isStyleReject(text)) return false;
  return true;
}

function sanitizeProductTitleForWriter(plan: XSocialPlan): string {
  if (plan.subject && plan.contentType && plan.contentType !== "作品紹介") {
    return `${plan.subject}の${plan.contentType}`;
  }
  if (plan.subject) return `${plan.subject}の作品`;
  if (plan.contentType && plan.contentType !== "作品紹介") return plan.contentType;
  return "作品紹介";
}

/**
 * Keep the whole non-adult sentences of an LLM draft — does not invent new facts. Adult words are
 * never cut out of a sentence: that left holes such as 「ベッドで を当てられて」 (2026-11-27).
 */
function salvageNonAdultBody(raw: string): string | null {
  const text = raw.replace(/\s+/g, " ").trim();
  if (!text) return null;
  const kept = text
    .split(/([。！？])/u)
    .reduce<string[]>((acc, part, i, arr) => {
      if (i % 2 === 1) return acc;
      const punct = arr[i + 1] ?? "。";
      const sent = `${part.trim()}${punct === "。" || punct === "！" || punct === "？" ? punct : "。"}`;
      const t = sent.replace(/[。！？]+$/u, "").trim();
      if (t.length < 10) return acc;
      if (isAdultUnsafe(sent)) return acc;
      if (/[はがをにとの]$/u.test(t)) return acc;
      acc.push(ensurePeriod(t));
      return acc;
    }, [])
    .slice(0, 4);
  const body = kept.join("");
  if (!body || body.replace(/\s+/g, "").length < 28) return null;
  if (isAdultUnsafe(body)) return null;
  return body;
}

/**
 * Offline / unit-test weave only. Not used as production publish fallback when LLM is available.
 */
export function synthesizeXSocialFromPlan(plan: XSocialPlan): SocialWriteResult {
  if (plan.viability === "X_POSTABLE") {
    const grounded = composeGroundedIntro(plan);
    if (grounded) {
      return { body: grounded, sentences: [grounded], mode: "editorial_synthesize" };
    }
  }
  if (plan.viability === "X_INSUFFICIENT_MATERIAL") {
    return { body: "", sentences: [], mode: "editorial_synthesize" };
  }
  const safe = (raw: string | null | undefined): string | null => {
    if (!raw) return null;
    const t = softNormalize(raw);
    if (!t || detectXAdultExpressions(t).hit) return null;
    if (/が出演する作品|を軸にした作品紹介|時間収録のまとめ|の近作では|見どころとして|がどう展開するか気になる/u.test(t)) {
      return null;
    }
    return t;
  };
  const subject = plan.subject?.trim() || null;
  const premise = safe(plan.corePremise) || safe(plan.allowedClaims[0]);
  const primary = safe(plan.primaryAppeal) || safe(plan.allowedClaims[1]);
  const secondary = safe(plan.secondaryAppeal) || safe(plan.concreteDetails[0]);
  const why = safe(plan.whyThisWork);
  const contentType = plan.contentType && plan.contentType !== "作品紹介" ? plan.contentType : null;

  const sentences: string[] = [];
  if (subject && premise && premise.length >= 4) {
    sentences.push(ensurePeriod(`${subject}の${contentType || "作品"}として、${premise}に焦点を当てて紹介する`));
  } else if (premise && premise.length >= 10) {
    sentences.push(ensurePeriod(`${premise}が焦点だ`));
  } else if (subject && primary) {
    sentences.push(ensurePeriod(`${subject}は、${primary}が焦点だ`));
  } else if (subject && contentType) {
    sentences.push(ensurePeriod(`${subject}の${contentType}が焦点だ`));
  } else if (primary) {
    sentences.push(ensurePeriod(`${primary}が焦点だ`));
  }

  const used = sentences.join("");
  const featureClaim =
    plan.allowedClaims
      .map(safe)
      .find(
        (c) =>
          c &&
          !used.includes(c) &&
          /尻テク|業界トップ|\d+作品|\d+時間|ギブアップ|シリーズ|エステ|タクシー|ランナー|合宿|町内|収録/u.test(c),
      ) ?? null;
  if (featureClaim && sentences.length < 3) {
    sentences.push(ensurePeriod(`${featureClaim}も焦点だ`));
  } else if (why && !used.includes(why) && sentences.length < 3) {
    sentences.push(ensurePeriod(why));
  } else if (
    primary &&
    premise &&
    primary !== premise &&
    !used.includes(primary) &&
    sentences.length < 3 &&
    /[はがをにで]/u.test(primary)
  ) {
    sentences.push(ensurePeriod(`${primary}も焦点だ`));
  } else if (secondary && !used.includes(secondary) && sentences.length < 3 && /[はがをにで]/u.test(secondary)) {
    sentences.push(ensurePeriod(secondary));
  } else if (subject && sentences.length < 2) {
    const extra = plan.allowedClaims
      .map(safe)
      .find((claim) => claim && claim !== premise && !used.includes(claim) && claim.length <= 28);
    if (extra) sentences.push(ensurePeriod(`${subject}では、${extra}も焦点だ`));
  }

  if (sentences.length === 0 && subject) {
    sentences.push(ensurePeriod(`${subject}の作品が焦点だ`));
  }

  const flat: string[] = [];
  for (const sent of sentences) {
    for (const p of sent.split(/。/u).map((x) => x.trim()).filter(Boolean)) {
      flat.push(ensurePeriod(p));
    }
  }
  const capped = flat.slice(0, 4);
  return { body: capped.join(""), sentences: capped, mode: "editorial_synthesize" };
}

function extractBody(output: unknown): string | null {
  if (!output || typeof output !== "object") return null;
  const o = output as Record<string, unknown>;
  if (typeof o.body === "string" && o.body.trim()) return o.body.trim();
  if (typeof o.text === "string" && o.text.trim()) return o.text.trim();
  return null;
}

/** Keep the writer's own punctuation and line breaks. Sentences are only split for review. */
function finalizeBody(cleaned: string): SocialWriteResult {
  const body = cleaned.trim();
  return { body, sentences: splitXSentences(body), mode: "llm" };
}

export function splitXSentences(body: string): string[] {
  return (body.match(/[^。！？!?\n]+[。！？!?]*/gu) ?? []).map((s) => s.trim()).filter(Boolean);
}

/** Spaces collapse; line breaks stay (at most one blank line). */
export function normalizeXBodyWhitespace(text: string): string {
  return text
    .replace(/[ \t\u3000]+/gu, " ")
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

export function buildXSocialWriterPrompts(
  plan: XSocialPlan,
  opts?: { revisionHints?: string[]; previousBody?: string | null },
): {
  systemInstruction: string;
  userPrompt: string;
  outputSchema: Record<string, unknown>;
} {
  // 2026-11-17: the writer only saw one clipped clause (FOCUS), so it did not know what the work was.
  // It now reads the whole official information and picks the scene itself.
  const writerSource = {
    WORK_KIND: plan.contentType ?? null,
    ARTICLE_TITLE: plan.articleTitle ?? null,
    ARTICLE: plan.articleText ?? null,
    TITLE: plan.productTitle,
    PERFORMERS: plan.canonicalContext.performers,
    SERIES: plan.canonicalContext.seriesName,
    OFFICIAL_DESCRIPTION: plan.officialDescription ?? null,
    FACTS: dedupeStrings([...(plan.semanticFacts ?? []).map((fact) => fact.value), ...plan.allowedClaims]),
  };
  const hints = (opts?.revisionHints ?? []).filter(Boolean);
  const prev = (opts?.previousBody ?? "").trim();
  return {
    systemInstruction: X_SOCIAL_WRITER_SYSTEM,
    userPrompt: [
      "レビュー記事の予告になるX投稿を1つ。公式説明の要約にしない。",
      "URLもハッシュタグも営業CTAも書かない。記事のリンクは返信に付く。",
      "書き出しを毎回同じにしない。",
      `日本語で${X_SOCIAL_BODY_MAX_WEIGHTED / 2}字以内（Xの文字数制限）。改行や「！」「？」は自然なら使ってよい。`,
      hints.length ? `Revision requirements:\n- ${hints.join("\n- ")}` : "",
      prev
        ? `Previous draft (do not copy flaws; rewrite from grounded plan):\n${prev.slice(0, 280)}`
        : "",
      plan.writerAdvice?.length
        ? `BRAIN_ADVICE（過去の不合格と手直しから。言い回しは真似しない）:\n- ${plan.writerAdvice.join("\n- ")}`
        : "",
      "SOURCE（作品について書いてよいのはここにあることだけ。ARTICLE は紹介するレビュー記事の本文。場面は ARTICLE から選ぶ。主役は ARTICLE_TITLE に出てくる出演者）:",
      JSON.stringify(writerSource, null, 2),
    ]
      .filter(Boolean)
      .join("\n"),
    outputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["body"],
      properties: {
        body: { type: "string", minLength: 8, maxLength: X_SOCIAL_BODY_MAX_WEIGHTED / 2 },
      },
    },
  };
}

async function executeWriterOnce(
  plan: XSocialPlan,
  opts: {
    llm: LLMProvider;
    model?: string;
    revisionHints?: string[];
    previousBody?: string | null;
    promptIdentifier: string;
  },
): Promise<string | null> {
  const prompts = buildXSocialWriterPrompts(plan, {
    revisionHints: opts.revisionHints,
    previousBody: opts.previousBody,
  });
  const result = await opts.llm.executeTask({
    taskType: "GENERATION_X_SOCIAL",
    promptIdentifier: opts.promptIdentifier,
    promptVersion: X_SOCIAL_WRITER_PROMPT_VERSION,
    systemInstruction: prompts.systemInstruction,
    userPrompt: prompts.userPrompt,
    outputSchema: prompts.outputSchema,
    model: opts.model,
    temperature: X_SOCIAL_LLM_TEMPERATURE,
    input: {
      xPlan: plan,
      productTitle: sanitizeProductTitleForWriter(plan),
      allowedClaims: plan.allowedClaims,
      revisionHints: opts.revisionHints ?? [],
    },
  });
  const body = extractBody(result.output);
  if (!body) return null;
  return normalizeXBodyWhitespace(body.replace(/https?:\/\/\S+/gu, ""));
}

/**
 * Write X copy. Uses LLM when provided; otherwise offline synthesize (tests only).
 * When LLM is configured, never synthesize a publish body.
 *
 * Stability rule: adult-unsafe drafts are salvaged (strip) then retried with safe facts only.
 * Style/puffery rejects are returned to Review (not emptied) so Rewrite keeps failure context.
 */
export async function writeXSocialCopy(
  plan: XSocialPlan,
  opts?: {
    llm?: LLMProvider | null;
    model?: string;
    revisionHints?: string[];
    previousBody?: string | null;
  },
): Promise<SocialWriteResult> {
  const llm = opts?.llm ?? null;
  if (llm) {
    try {
      const cleaned = await executeWriterOnce(plan, {
        llm,
        model: opts?.model,
        revisionHints: opts?.revisionHints,
        previousBody: opts?.previousBody,
        promptIdentifier: "x.social.generate",
      });
      if (cleaned) {
        if (isPublishableWriterBody(cleaned)) {
          return finalizeBody(cleaned);
        }
        // Adult leak → strip non-adult sentences first (no invention).
        if (isAdultUnsafe(cleaned)) {
          const salvaged = salvageNonAdultBody(cleaned);
          if (salvaged && isPublishableWriterBody(salvaged)) {
            return finalizeBody(salvaged);
          }
          if (salvaged && !isAdultUnsafe(salvaged)) {
            return finalizeBody(salvaged);
          }
          const safeOnlyPlan: XSocialPlan = {
            ...plan,
            productTitle: sanitizeProductTitleForWriter(plan),
            corePremise: plan.allowedClaims[0] ?? plan.corePremise,
            primaryAppeal: plan.allowedClaims[1] ?? plan.primaryAppeal,
            secondaryAppeal: null,
            concreteDetails: [],
            workUnderstanding: [],
            angle: plan.angle || plan.allowedClaims[0] || plan.subject || "",
            readerHook: plan.allowedClaims[0] ?? plan.readerHook,
            whyThisWork: plan.allowedClaims[1] ?? plan.whyThisWork,
          };
          const retryHints = [
            ...(opts?.revisionHints ?? []),
            "Use only OFFICIAL_SOURCE.",
            "Describe cast and setting only — never sexual acts or body focus.",
            "No CTA, no mechanical templates, no empty praise.",
          ];
          const retryClean = await executeWriterOnce(safeOnlyPlan, {
            llm,
            model: opts?.model,
            revisionHints: retryHints,
            previousBody: salvaged || cleaned,
            promptIdentifier: "x.social.generate.retry_safe",
          });
          if (retryClean && isPublishableWriterBody(retryClean)) {
            return finalizeBody(retryClean);
          }
          if (retryClean && isAdultUnsafe(retryClean)) {
            const retrySalvage = salvageNonAdultBody(retryClean);
            if (retrySalvage && !isAdultUnsafe(retrySalvage)) {
              return finalizeBody(retrySalvage);
            }
          }
          if (retryClean && !isAdultUnsafe(retryClean)) {
            // Style-only issues → let Review + Rewrite handle with exact codes.
            return finalizeBody(retryClean);
          }
          // Keep empty so Review/Rewrite see EMPTY_BODY with exact codes (no synthesize publish).
          return { body: "", sentences: [], mode: "llm" };
        }
        // Style/puffery only — keep body for Review so Rewrite receives real failure codes.
        return finalizeBody(cleaned);
      }
    } catch (err) {
      // A model, network, quota, or gate failure is not a draft. Let the caller record it as a
      // transient generation failure instead of reviewing an empty body.
      throw err instanceof Error ? err : new Error(String(err));
    }
    return { body: "", sentences: [], mode: "llm" };
  }
  return synthesizeXSocialFromPlan(plan);
}

/** Relation sentence. Returns null when the only possible sentence is a spec readout. */
export function composeGroundedIntro(plan: XSocialPlan): string | null {
  if (plan.viability === "X_INSUFFICIENT_MATERIAL") return null;
  const relations = plan.semanticRelations ?? [];
  const primary = (plan.semanticFacts ?? []).filter((fact) => fact.salience === "primary");
  if (primary.length === 0 || relations.length === 0) return null;
  const who = plan.subject?.trim() || "";
  const rel = (type: string) => relations.filter((item) => item.type === type);
  const described = rel("described_as")[0];
  const premise = rel("has_premise")[0];
  const feature = rel("has_feature")[0];
  const belongs = rel("belongs_to")[0];
  const appears = rel("appears_in")[0];
  const formats = rel("has_format").map((item) => item.to);
  const runtimes = rel("has_runtime").map((item) => item.to);
  const volumes = rel("has_volume").map((item) => item.to);

  if (described && appears) {
    const format = formats.includes("配信限定") ? "配信限定の" : "";
    return `${described.from}は、${described.to}として、${format}${appears.to}に出演している。`;
  }
  if (premise) {
    const work = who && appears ? `${who}の${premise.from}` : premise.from;
    const extra = [...runtimes, ...volumes].slice(0, 2);
    if (/[うくぐすつぬぶむる]$/u.test(premise.to)) {
      return `${work}は、${premise.to}。`;
    }
    if (/参加$/u.test(premise.to)) {
      const label = extra.length ? `${extra.join("、")}で、` : "";
      return `${work}は、${label}${premise.to}する。`;
    }
    const runtime = runtimes[0] ? `${runtimes[0]}で` : "";
    return `${work}は、${premise.to}を${runtime}収録している。`;
  }
  if (feature) {
    const campaign = belongs?.to || feature.from;
    const person = who || appears?.from || "";
    if (!person) return null;
    return `${person}は、${feature.to}の${campaign}に出演している。`;
  }
  const project = primary.find((fact) => fact.role === "what" && !/完全主観|周年|祭り/u.test(fact.value));
  if (project && (who || appears)) {
    const person = who || appears?.from || "";
    const campaign = belongs?.to;
    const name = campaign ? `${campaign}の${project.value}` : project.value;
    return `${person}は、${name}に出演している。`;
  }
  return null;
}

export function writeXSocialCopySync(plan: XSocialPlan): SocialWriteResult {
  return synthesizeXSocialFromPlan(plan);
}

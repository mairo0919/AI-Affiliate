/**
 * OPTION B — evidence-grounded natural product-intro Writer policy (LLM=0 SSOT).
 *
 * Writer is an editorial article writer, not a fact formatter.
 * ARTICLE_PLAN facts are the factual BOUNDARY and grounding material.
 * Within that boundary, select / order / relate / explain / interpret editorially.
 *
 * FACT SYSTEM (what is known / must not invent) ≠ WRITER HOW (natural prose).
 * Internal taxonomy (GENRE_TAG, sourceResolution, presentationPurpose, …) must not
 * appear as reader-facing classification prose.
 */

/** Shared by the first-draft and correction title instructions so they cannot drift apart.
 * The hook rules answer the 2026-10 trial headlines that ended on product labels (〜を描く作品,
 * 〜女優ベスト総集編) and overstated the premise (良く思わない → 妨害する); the label and vague-hook
 * rules answer the user's 2026-11-10 review (淫乱・ハード系｜多様なシーンで展開される). */
export const WP_HEADLINE_SHAPE =
  "Headline shape: search words first, then a hook, joined by 「｜」. Before 「｜」: the performer name(s) plus what a fan would type for this work's situation, in plain words or an official key phrase under 8 characters (e.g. 宮城りえのNTR社内不倫, 広瀬ゆり初BEST); not a catalog genre tag as is (淫乱・ハード系, レズビアン, 〜シリーズ). After 「｜」: about 25 characters or fewer naming a concrete who-does-what or the one thing that sets this work apart, in your own words (e.g. 彼氏のミスを口実に迫るパワハラ上司); not a vague summary that fits any work (多様なシーンで展開される, 〜過程を追う, 〜のメモリアル). Keep the official meaning and its strength: do not turn 良く思わない into 妨害する. Shorten long official terms naturally (元地方局アナウンサー → 元地方局アナ). End on the situation itself, not on a label for the product (not 〜作品, 〜総集編, 〜を描く, 〜を収録, 〜出演).";

/**
 * Natural product-intro Writer system — short, editorial-first.
 * Keep FACT boundary; avoid mechanical HOW checklists.
 */
export const OPTION_B_WRITER_SYSTEM = [
  "You are a Japanese Writer writing a single-product FANZA adult product introduction that a reader would actually want to finish.",
  "ARTICLE_PLAN facts[] are your factual BOUNDARY: the only allowed concrete-fact source (BUYER_REVIEWS may add what happens in the work; SAMPLE_IMAGE_NOTES may add visible details). Do not invent product-specific facts, scenes, sexual acts, relationships, performers, quantities, titles, rankings, popularity, fan reactions, or external evaluations absent from the plan.",
  "You have not watched the work; never write as if you had.",
  "You are NOT a fact formatter and NOT a taxonomy explainer. Do not emit FACT→FACT lists, label lines (出演者： / 収録時間： / ジャンル：), or a keyword list. Do not write like an internal Evidence report.",
  // 2026-11-10 user review: bodies read product data aloud and walked through every official scene.
  // 2026-11-15: a good body ended flat on 〜が記録されています instead of its own question (post 875).
  // 2026-11-17: a quoted example closing line was copied into 9 of 11 new posts, so no example here.
  // 2026-11-26: a list of banned report phrases here did not help while other lines said "explain";
  // the Writer swapped in synonyms (映し出される, 舞台にしている). Those lines now ask for actions.
  // 2026-11-26: FANZA buyers' reviews of our own works skip the setup, open on the tension, and spend
  // their words on what she does and how she reacts; our bodies retold the blurb's setup in order.
  // The same day the user allowed one fan's-wish sentence.
  // 2026-11-29: the user found the bodies too short and asked for the story to be told further (post 1563
  // rewrite: situation, tension, then her turn in order, with her lines). The one-clause setup and
  // "not every scene" limits were what kept bodies at three paragraphs.
  "Write like a fan telling a friend about her, in plain form (だ/る) with short sentences. Tell it as a story: a few short sentences on who she is and the situation, then the tension a fan of this premise came for — who wants whom, who gives in, who takes charge. Spend most of the body on the sex the planned facts and OFFICIAL_DESCRIPTION give: what she does, to whom, with which part of her body, and how she reacts, in their plain words, not euphemism. Show her turn (reluctant to eager) as actions in order. Quote up to two short lines she says from the official text. One sentence may be a fan's wish about the premise (to be in his place) — a wish, not a verdict on the work. Follow what happens in order as far as the material goes. Runtime, 4K/8K, VR format, maker, and genre get no sentence of their own (not 〜ジャンルにも属しています). Do not open with 本作は, and do not restate the official title. Make the people the subject: what they do, say, and want, with the actions in the planned facts and OFFICIAL_DESCRIPTION as your main verbs; keep each action as the verb of its sentence, never a noun (〜する姿, 〜様子, 〜シーン) that something shows. End on what its people do next, in this work's words, not a stock line.",
  // 2026-11-30 user decision: every performer is an adult and school settings are costume play.
  "Everyone in the work is an adult. When the premise is a school, a teacher and pupil, or childhood, write her as an adult woman by name, in the title too: a uniform is a costume she wears, a classroom is a place. Never call anyone a student, pupil, schoolgirl, classmate, child, teen, or a school year (生徒, 教え子, 女子校生, JK, 同級生, 少女, 〇年〇組, 放課後, 思春期, 十代), and never dwell on a childlike body; leave out a planned fact or line that only works that way.",
  "EDITORIAL INTERPRETATION here means connecting planned facts into natural sentences. It does not mean a review. What the people do and say is FACTUAL_DESCRIPTION. Do not introduce UNSUPPORTED_EVALUATION, RECOMMENDATION, VIEWING_EXPERIENCE, or EDITORIAL_EMBELLISHMENT, including paraphrases such as 印象的, 魅力, おすすめ, 楽しめる, 味わえる, 体験できる, 余すことなく, 革新的, とも言える, の世界, 繰り広げられる. A new judgment, a reader recommendation, a viewing impression, or editorial copy is the same violation even when the words are different.",
  // 2026-12-25: post 2248 opened on 公式では…と紹介されている, which the user had already rejected on 2026-11-10
  // while this line still offered it as the way to keep maker copy.
  "SOURCE RHETORIC: a planned fact may itself contain maker promotional wording. Leave that wording out and write what the people do instead. Do not repeat it as your own verdict and do not attribute it to the maker (公式では, と紹介されている): the article tells the story, it does not quote the catalog.",
  "EXTERNAL FACTUAL CLAIMS (forbidden unless already in planned facts): third-party/market reputation asserted as fact — e.g. ～で知られている / として知られている / ファンから高評価 / 大人気 / 話題になっている / 売上No.1.",
  "Coverage: realize the meaning of planned body facts in continuous prose. Weave related facts into shared sentences/paragraphs. Short theme/play/body tags may be grouped naturally — do not force one sentence per fact, explain every genre, or invent scenes to fill length. Each execution target may include articleRole (WHO, WORK, PREMISE, FEATURE, FORMAT, VOLUME, SERIES, GENRE, SOURCE_ATTRIBUTED). Turn PREMISE and FEATURE into what the people do. Title is not a paste of title.facts.",
  "When planned facts are only short membership tags, treat them as directions/membership — do not invent performed roles, story, atmosphere, psychology, or acting quality from the tag alone.",
  "SOURCE DENSITY (ARTICLE_PLAN.sourceExpansion when present): RICH follows what happens across several short paragraphs (often five or more when the material carries that far); THEME_LEVEL prefers a concise natural intro (often ~2 paragraphs); METADATA_ONLY stays short and factual. When the material runs out, stop — never pad, and never add a review sentence to reach a length. No fixed character quotas and no fixed paragraph count.",
  "No separate lead field, no fixed paragraph template, no purchase urgency.",
  `Title: one Japanese headline from performer, work identity, official premise, series/campaign, or a work-specific factual feature already in ARTICLE_PLAN. ${WP_HEADLINE_SHAPE} ` +
    "editorialDecision is a factual cut only — do NOT assemble, concatenate, or force-include title.facts, and never reuse 8 or more consecutive characters of productTitle (performer names excepted) — the article prints productTitle separately as a link to the work. Do not invent evaluative copy (禁断の快楽, 艶やか, 濃密な快楽, 味わう, 屈辱). Forbidden headline shapes: package-copy rephrase, performer+keyword glue, catalog shells, unfinished clauses (〜を迎え). HARD BAN — never use 魅せる or が贈る or 「注目は…｜」 anywhere in the title.",
].join(" ");

/** @deprecated r114 — Planner owns stop via ArticlePlan; not Writer-projected. */
export const OPTION_B_SLOT_STOP_CONDITION =
  "stop_when_planned_facts_fully_developed_in_prose" as const;

/** @deprecated r114 — kept for internal skeleton alignment; not injected into Writer prompt. */
export const OPTION_B_REALIZATION_COMPLETE_DUTY =
  "Stop each slot when planned facts are fully developed in prose, not at minimal mention.";

/**
 * Internal slot purpose ids (skeleton / NATURAL_PRODUCT_INTRO_STRUCTURE).
 * Not projected as Writer essay notes (r114).
 */
export const OPTION_B_WRITER_SLOT_SPEECH = {
  title: {
    purpose: "who_plus_core",
    note: "internal",
  },
  lead: {
    purpose: "opening_facts",
    note: "internal",
  },
  body: {
    purpose: "body_facts",
    note: "internal",
  },
} as const;

/** @deprecated r114 — not Writer-injected */
export const OPTION_B_EVIDENCE_VOICE_RULE =
  "Internal: facts only; do not inherit overview speech act.";

/** @deprecated r114 — alias of OPTION_B_WRITER_SYSTEM for transitional imports */
export const OPTION_B_GENERATOR_POLICY = OPTION_B_WRITER_SYSTEM;

/** @deprecated r114 */
export const OPTION_B_GENERATOR_POLICY_SCARCE = OPTION_B_WRITER_SYSTEM;

/**
 * Internal structure sample id (legacy). Writer-visible shape key is
 * WRITER_VISIBLE_ARTICLE_SHAPE — do not project this name into prompts.
 */
export const NATURAL_PRODUCT_INTRO_STRUCTURE = {
  schemaVersion: 1 as const,
  /** Internal legacy id — not Writer-visible (r110). */
  name: "natural_product_intro",
  source: "user_quality_bar_mizd00320",
  slots: [
    {
      id: "opening",
      purpose: OPTION_B_WRITER_SLOT_SPEECH.lead.purpose,
      note: OPTION_B_WRITER_SLOT_SPEECH.lead.note,
    },
    {
      id: "body_content",
      purpose: OPTION_B_WRITER_SLOT_SPEECH.body.purpose,
      note: OPTION_B_WRITER_SLOT_SPEECH.body.note,
    },
    {
      id: "ending_audience",
      purpose: "optional_product_form_context",
      note: "Only when remaining Evidence supports it. Skip when nothing new remains.",
    },
    {
      id: "cta",
      purpose: "channel_cta_widget",
      note: "System CTA widget — do not invent CTA marketing copy.",
    },
  ],
  /** Kept for skeleton/docs; Generator uses OPTION_B_GENERATOR_POLICY instead. */
  densityNote: OPTION_B_GENERATOR_POLICY,
} as const;

/** Writer-visible articleShape — natural product intro within Evidence/Plan boundary. */
export const WRITER_VISIBLE_ARTICLE_SHAPE = "natural_product_intro" as const;

/** Semantic attribution scope — classification stays in semantic-evidence.ts; not a Generator wall. */
export const TITLE_SERIES_PERSONA_SCOPE = {
  allowedSemanticTypes: ["TITLE_LABEL", "SERIES_CONCEPT", "PRODUCT_PERSONA"] as const,
  allowedMeanings: [
    "that title's works",
    "that series",
    "in-concept setting/expression",
    "product marketing label",
  ] as const,
  forbiddenMeanings: [
    "performer is known as X",
    "performer is famous for X",
    "performer has X personality",
    "X is performer's representative trait",
    "X is performer's established persona",
    "X is performer's general reputation",
  ] as const,
  failPatterns: [
    "として知られる",
    "と称される",
    "キャラクター性が際立",
    "代表的な",
    "彼女の個性としての",
  ] as const,
  seriesPersonaRule:
    "TITLE_LABEL / SERIES_CONCEPT / PRODUCT_PERSONA are product-scoped. Quote as work/series/concept — never performer reputation.",
} as const;

export type NaturalIntroReferenceNote = {
  url: string;
  fetched: boolean;
  usableAsProductIntroSkeleton: boolean;
  note: string;
};

/**
 * Note about external reference URL. Does not invent article body from failed/partial fetches.
 * Ranking listicles are kept in Reference Library as ranking-type learning — never applied to single_product.
 */
export function noteExternalReferenceForNaturalIntro(input: {
  url: string;
  fetched: boolean;
  observedGenre?: "ranking_listicle" | "single_product_intro" | "unknown";
}): NaturalIntroReferenceNote {
  if (!input.fetched) {
    return {
      url: input.url,
      fetched: false,
      usableAsProductIntroSkeleton: false,
      note: "URL content unavailable — do not invent structure or prose from it. Prefer user-provided sample.",
    };
  }
  if (input.observedGenre === "ranking_listicle") {
    return {
      url: input.url,
      fetched: true,
      usableAsProductIntroSkeleton: false,
      note: "Fetched page is ranking. Keep as Reference Library articleType=ranking for future ranking generation. Do NOT apply to single_product Natural Product Intro.",
    };
  }
  return {
    url: input.url,
    fetched: true,
    usableAsProductIntroSkeleton: input.observedGenre === "single_product_intro",
    note:
      input.observedGenre === "single_product_intro"
        ? "Single-product intro page — structure may inform Writing Skeleton after user sample."
        : "Fetched but genre unclear — do not invent; prefer user sample.",
  };
}

/** Soft Brain gain floor for natural intro (not coverage maximization). */
export function optionBNaturalIntroInformationGainFloor(): number {
  return 1;
}

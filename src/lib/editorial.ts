import { readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import YAML from "yaml";
import { creditedPullRequestAuthor, isBotLogin, loadContributorCache, type ContributorProfile } from "./contributors";
import { queryContent, readContentStore, type ContentQuery, type StoredContent } from "./content-store";
import { publishedPostsForWindow } from "./published-posts";
import { linkReleasePosts } from "./releases";
import type { Article, ArticleExternalSource, ArticleMedia, ArticleSource, Edition, ReleaseEvent, ReleasePreview, RoadmapUpdate } from "./types";
import { queryPullRequests, readPullRequestStore, type PullRequestQuery, type StoredPullRequest } from "./pr-store";
import { isHacsIndexAddition } from "./hacs";
import { calendarEventCandidates, resolveEditorialEvents, type EditorialEventPlan } from "./events";
import type { ReleaseCycle } from "./releases";
import { readRoadmapStore, queryRoadmap, type RoadmapSnapshot } from "./roadmap-store";
import { extractMediaUrls } from "../../scripts/collect";

interface AiConfig {
  model: string;
  reasoning_effort: "minimal" | "low" | "medium" | "high";
  max_parallel_reporters: number;
  max_history_queries_per_reporter: number;
}

interface EditorialTrackConfig {
  slug: string;
  name: string;
  prompt: string;
  enabled?: boolean;
}

interface FeedSourceConfig {
  id: string;
  name: string;
  kind: "official" | "google_alert";
  desk?: string;
  enabled?: boolean;
}

export interface RecentPublishedArticle {
  date: string;
  title: string;
  topics: string[];
  kind: Article["kind"];
  placement: Article["placement"];
}

export interface ActiveBetaWindow {
  product: string;
  betaStart: string;
  releaseDate: string;
}

interface ReporterProposal {
  id: string;
  title: string;
  dek: string;
  body: string[];
  kind: "daily" | "weekly_recap";
  score: number;
  contributors: string[];
  topics: string[];
  continuity: string | null;
  pullRequestIds: string[];
  contentSourceIds: string[];
  roadmapSourceIds?: string[];
  media: Array<{ type: "image" | "video"; url: string; alt: string; caption: string | null; poster: string | null }>;
}

interface EditorArticle extends ReporterProposal {
  placement: "lead" | "feature" | "brief";
  frontPage?: boolean;
}

interface RoadmapUpdatePlan {
  id: string;
  title: string;
  summary: string;
  roadmapSourceIds: string[];
  articleId?: string | null;
}

interface ResponseOutputItem {
  type: string;
  name?: string;
  call_id?: string;
  arguments?: string;
}

interface ApiResponse {
  id: string;
  output_text?: string;
  output?: ResponseOutputItem[];
  error?: { message?: string };
}

interface EditorialOptions {
  root: string;
  editionPath: string;
  apiKey: string;
  modelOverride?: string;
  fetcher?: typeof fetch;
}

const proposalSchema = {
  type: "object",
  additionalProperties: false,
  required: ["proposals"],
  properties: {
    proposals: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "title", "dek", "body", "kind", "score", "contributors", "topics", "continuity", "pullRequestIds", "contentSourceIds", "roadmapSourceIds", "media"],
        properties: {
          id: { type: "string" },
          title: { type: "string" },
          dek: { type: "string" },
          body: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 5 },
          kind: { type: "string", enum: ["daily", "weekly_recap"] },
          score: { type: "number", minimum: 0, maximum: 100 },
          contributors: { type: "array", items: { type: "string" } },
          topics: { type: "array", items: { type: "string" } },
          continuity: { type: ["string", "null"] },
          pullRequestIds: { type: "array", items: { type: "string" } },
          contentSourceIds: { type: "array", items: { type: "string" } },
          roadmapSourceIds: { type: "array", items: { type: "string" } },
          media: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["type", "url", "alt", "caption", "poster"],
              properties: {
                type: { type: "string", enum: ["image", "video"] },
                url: { type: "string" },
                alt: { type: "string" },
                caption: { type: ["string", "null"] },
                poster: { type: ["string", "null"] },
              },
            },
          },
        },
      },
    },
  },
} as const;

const editorSchema = {
  type: "object",
  additionalProperties: false,
  required: ["articles", "events", "roadmapUpdates"],
  properties: {
    articles: {
      type: "array",
      items: {
        ...(proposalSchema.properties.proposals.items as object),
        required: [...proposalSchema.properties.proposals.items.required, "placement", "frontPage"],
        properties: {
          ...proposalSchema.properties.proposals.items.properties,
          placement: { type: "string", enum: ["lead", "feature", "brief"] },
          frontPage: { type: "boolean", description: "True for selected front-page articles. False only to preserve an already published article route without front-page placement." },
        },
      },
    },
    roadmapUpdates: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "title", "summary", "roadmapSourceIds", "articleId"],
        properties: {
          id: { type: "string" },
          title: { type: "string" },
          summary: { type: "string" },
          roadmapSourceIds: { type: "array", minItems: 1, items: { type: "string" } },
          articleId: { type: ["string", "null"], description: "Optional related full article ID in this edition; otherwise link the public source." },
        },
      },
    },
    events: {
      type: "array",
      maxItems: 8,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["name", "date", "endDate", "accent", "contentSourceId"],
        properties: {
          name: { type: "string" },
          date: { type: "string" },
          endDate: { type: ["string", "null"] },
          accent: { type: "string", enum: ["blue", "green", "rust"] },
          contentSourceId: { type: "string" },
        },
      },
    },
  },
} as const;

const historyTool = {
  type: "function",
  name: "query_pr_history",
  description: "Query older merged pull requests in the local OHF Daily store. Use exact repository, author, or label filters when known. Results are local and require no GitHub request.",
  strict: true,
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["repository", "author", "label", "text", "since", "before", "limit"],
    properties: {
      repository: { type: ["string", "null"], description: "Exact owner/repository name." },
      author: { type: ["string", "null"], description: "Exact GitHub login." },
      label: { type: ["string", "null"], description: "Exact normalized label, for example integration: solaredge." },
      text: { type: ["string", "null"], description: "Case-insensitive title/body text search." },
      since: { type: ["string", "null"], description: "Optional ISO timestamp or YYYY-MM-DD lower bound." },
      before: { type: ["string", "null"], description: "Optional ISO timestamp or YYYY-MM-DD upper bound." },
      limit: { type: "integer", minimum: 1, maximum: 30 },
    },
  },
} as const;

const contentHistoryTool = {
  type: "function",
  name: "query_content_history",
  description: "Query older official posts and external coverage in the local OHF Daily store. Google Alert results remain discovery leads unless corroborated by a pull request or official post.",
  strict: true,
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["kind", "source", "text", "since", "before", "limit"],
    properties: {
      kind: { type: ["string", "null"], enum: ["official_post", "external_coverage", null] },
      source: { type: ["string", "null"], description: "Exact publisher or feed display name." },
      text: { type: ["string", "null"], description: "Case-insensitive title/body/source text search." },
      since: { type: ["string", "null"], description: "Optional ISO timestamp or YYYY-MM-DD lower bound." },
      before: { type: ["string", "null"], description: "Optional ISO timestamp or YYYY-MM-DD upper bound." },
      limit: { type: "integer", minimum: 1, maximum: 30 },
    },
  },
} as const;

const roadmapHistoryTool = {
  type: "function",
  name: "query_roadmap_history",
  description: "Query local public roadmap snapshots and their factual revisions. Use an exact repository/issue number or project/text match to connect implementation with an opportunity. Baselines are context, not newly announced work; observed timestamps are not issue or status-change dates. Drafts are excluded.",
  strict: true,
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["repository", "number", "status", "project", "text", "changedSince", "history", "limit"],
    properties: {
      repository: { type: ["string", "null"] },
      number: { type: ["integer", "null"] },
      status: { type: ["string", "null"] },
      project: { type: ["string", "null"] },
      text: { type: ["string", "null"] },
      changedSince: { type: ["string", "null"] },
      history: { type: "boolean", description: "Include older revisions to inspect evidenced changes." },
      limit: { type: "integer", minimum: 1, maximum: 30 },
    },
  },
} as const;

function compactRoadmapRecord(record: RoadmapSnapshot): object {
  return {
    ...record,
    body: (record.body ?? "").slice(0, 6_000),
    comments: [...record.comments].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).slice(-20)
      .map((comment) => ({ ...comment, body: comment.body.slice(0, 1_200) })),
    mediaUrls: roadmapMediaUrls(record),
  };
}

function roadmapMediaUrls(record: RoadmapSnapshot): string[] {
  return extractMediaUrls([record.body, ...record.comments.map((comment) => comment.body)].join("\n"));
}

function roadmapEditorialContext(records: RoadmapSnapshot[], edition: Edition, now = new Date()) {
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: edition.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  // Collection finishes after the rolling PR window ends. Keep that observation
  // time honest, without shifting the edition's date or PR reporting window.
  const cutoff = edition.date === today ? now.toISOString() : edition.generatedAt;
  const observed = records.filter((record) => record.observedAt <= cutoff);
  const latest = new Map<string, RoadmapSnapshot>();
  for (const record of [...observed].sort((a, b) => a.observedAt.localeCompare(b.observedAt) || a.revision - b.revision)) latest.set(record.id, record);
  return {
    cutoff,
    context: queryRoadmap([...latest.values()], { includeBaseline: true, includeRemoved: true, limit: Number.MAX_SAFE_INTEGER }),
    changes: queryRoadmap(observed, { changedSince: edition.windowStart, history: true, includeRemoved: true, limit: Number.MAX_SAFE_INTEGER }),
    baselineOnly: observed.length > 0 && observed.every((record) => record.changeKind === "baseline"),
  };
}

function roadmapContextSummary(record: RoadmapSnapshot): object {
  const latestComment = [...record.comments].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  return {
    id: record.id, title: record.title, url: record.url, repository: record.repository, number: record.number,
    status: record.status, mainProject: record.mainProject, area: record.area,
    author: record.author ?? null,
    problem: record.body.slice(0, 360), contentCreatedAt: record.contentCreatedAt,
    contentUpdatedAt: record.contentUpdatedAt, observedAt: record.observedAt,
    changeKind: record.changeKind, revision: record.revision, present: record.present,
    latestComment: latestComment ? {
      id: latestComment.id, url: latestComment.url, author: latestComment.author,
      authorName: latestComment.authorName ?? null,
      createdAt: latestComment.createdAt, updatedAt: latestComment.updatedAt,
      excerpt: latestComment.body.slice(0, 500),
    } : null,
  };
}

function roadmapQueryFromArguments(value: string | undefined): Parameters<typeof queryRoadmap>[1] {
  const parsed = JSON.parse(value ?? "{}") as Record<string, unknown>;
  return {
    repository: nullable(parsed.repository),
    number: typeof parsed.number === "number" ? parsed.number : undefined,
    status: nullable(parsed.status),
    project: nullable(parsed.project),
    text: nullable(parsed.text),
    changedSince: nullable(parsed.changedSince),
    history: parsed.history === true,
    includeBaseline: true,
    includeRemoved: true,
  };
}

function compactRecord(record: StoredPullRequest): object {
  return {
    id: String(record.id),
    number: record.number,
    repository: record.repository,
    organization: record.organization,
    title: record.title,
    description: (record.body ?? "").slice(0, 2400),
    author: record.author,
    authorProfile: record.authorProfile,
    mergedAt: record.mergedAt,
    labels: record.labels,
    mediaUrls: record.mediaUrls,
    stats: record.stats,
    isDependency: record.isDependency,
    firstContribution: record.firstContribution,
    isFirstContributionToRepository: record.isFirstContribution ?? false,
    url: record.url,
  };
}

function compactContentRecord(record: StoredContent, maximumBodyCharacters = 4_000): object {
  return {
    id: record.id,
    kind: record.kind,
    source: record.source,
    title: record.title,
    description: (record.body ?? "").slice(0, maximumBodyCharacters),
    author: record.author,
    publishedAt: record.publishedAt,
    updatedAt: record.updatedAt,
    mediaUrls: record.mediaUrls,
    url: record.url,
  };
}

async function apiRequest(fetcher: typeof fetch, apiKey: string, body: object): Promise<ApiResponse> {
  const response = await fetcher("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180_000),
  });
  const payload = (await response.json()) as ApiResponse;
  if (!response.ok) throw new Error(`OpenAI Responses API returned ${response.status}: ${payload.error?.message ?? "unknown error"}`);
  return payload;
}

function nullable(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function historyQueryFromArguments(value: string | undefined): PullRequestQuery {
  const parsed = JSON.parse(value ?? "{}") as Record<string, unknown>;
  return {
    repository: nullable(parsed.repository),
    author: nullable(parsed.author),
    label: nullable(parsed.label),
    text: nullable(parsed.text),
    since: nullable(parsed.since),
    before: nullable(parsed.before),
    limit: typeof parsed.limit === "number" ? Math.min(parsed.limit, 30) : 10,
  };
}

function contentQueryFromArguments(value: string | undefined): ContentQuery {
  const parsed = JSON.parse(value ?? "{}") as Record<string, unknown>;
  const kind = parsed.kind === "official_post" || parsed.kind === "external_coverage" ? parsed.kind : undefined;
  return {
    kind,
    source: nullable(parsed.source),
    text: nullable(parsed.text),
    since: nullable(parsed.since),
    before: nullable(parsed.before),
    limit: typeof parsed.limit === "number" ? Math.min(parsed.limit, 30) : 10,
  };
}

async function runReporter(
  fetcher: typeof fetch,
  apiKey: string,
  model: string,
  effort: AiConfig["reasoning_effort"],
  instructions: string,
  input: object,
  history: StoredPullRequest[],
  contentHistory: StoredContent[],
  maximumQueries: number,
  roadmapHistory: RoadmapSnapshot[] = [],
): Promise<ReporterProposal[]> {
  let previousResponseId: string | undefined;
  let nextInput: unknown = JSON.stringify(input);
  let queryCount = 0;

  while (true) {
    const response = await apiRequest(fetcher, apiKey, {
      model,
      instructions,
      input: nextInput,
      previous_response_id: previousResponseId,
      reasoning: { effort },
      tools: [historyTool, contentHistoryTool, roadmapHistoryTool],
      parallel_tool_calls: true,
      text: { format: { type: "json_schema", name: "ohf_reporter_proposals", strict: true, schema: proposalSchema } },
      metadata: { publication: "ohf-daily", stage: "reporter" },
    });
    const calls = (response.output ?? []).filter((item) => item.type === "function_call" && ["query_pr_history", "query_content_history", "query_roadmap_history"].includes(item.name ?? ""));
    if (calls.length === 0) {
      if (!response.output_text) throw new Error("Reporter returned neither tool calls nor structured output.");
      return (JSON.parse(response.output_text) as { proposals: ReporterProposal[] }).proposals;
    }
    if (queryCount + calls.length > maximumQueries) throw new Error(`Reporter exceeded its ${maximumQueries}-query local-history budget.`);
    queryCount += calls.length;
    nextInput = calls.map((call) => {
      const results = call.name === "query_roadmap_history"
        ? queryRoadmap(roadmapHistory, roadmapQueryFromArguments(call.arguments))
          .slice(0, Math.max(1, Math.min(30, Number(JSON.parse(call.arguments ?? "{}").limit) || 10)))
          .map(compactRoadmapRecord)
        : call.name === "query_content_history"
        ? queryContent(contentHistory, contentQueryFromArguments(call.arguments)).map(compactContentRecord)
        : queryPullRequests(history, historyQueryFromArguments(call.arguments)).map(compactRecord);
      return { type: "function_call_output", call_id: call.call_id, output: JSON.stringify({ results }) };
    });
    previousResponseId = response.id;
  }
}

async function mapConcurrent<T, U>(items: T[], limit: number, mapper: (item: T) => Promise<U>): Promise<U[]> {
  const output = new Array<U>(items.length);
  let cursor = 0;
  async function worker(): Promise<void> {
    while (cursor < items.length) {
      const index = cursor++;
      output[index] = await mapper(items[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, () => worker()));
  return output;
}

function monday(date: string): boolean {
  return new Date(`${date}T12:00:00Z`).getUTCDay() === 1;
}

function daysBefore(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() - days);
  return value.toISOString();
}

function localDateParts(date: Date, timeZone: string): Record<"year" | "month" | "day" | "hour" | "minute" | "second", number> {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  return Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, Number(part.value)])) as Record<"year" | "month" | "day" | "hour" | "minute" | "second", number>;
}

function localMidnight(date: string, timeZone: string): Date {
  const parsed = new Date(`${date}T12:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) throw new TypeError("Recap date must be a valid YYYY-MM-DD date.");
  const target = Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate());
  let candidate = target;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const parts = localDateParts(new Date(candidate), timeZone);
    const represented = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
    candidate -= represented - target;
  }
  return new Date(candidate);
}

function recapBounds(date: string, timeZone: string): { start: string; end: string } {
  const startDate = new Date(`${date}T12:00:00Z`);
  startDate.setUTCDate(startDate.getUTCDate() - 7);
  return {
    start: localMidnight(startDate.toISOString().slice(0, 10), timeZone).toISOString(),
    end: localMidnight(date, timeZone).toISOString(),
  };
}

export async function loadRecentPublishedArticles(
  editionDirectory: string,
  beforeDate: string,
  maximumEditions = 14,
): Promise<RecentPublishedArticle[]> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(beforeDate)) throw new TypeError("Recent article cutoff must use YYYY-MM-DD format.");
  if (!Number.isInteger(maximumEditions) || maximumEditions < 0) throw new TypeError("Recent edition limit must be a non-negative integer.");

  let filenames: string[];
  try {
    filenames = await readdir(editionDirectory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const selected = filenames
    .filter((filename) => /^\d{4}-\d{2}-\d{2}\.json$/.test(filename) && filename.slice(0, 10) < beforeDate)
    .sort((a, b) => b.localeCompare(a))
    .slice(0, maximumEditions);

  const editions = await Promise.all(selected.map(async (filename) => JSON.parse(
    await readFile(resolve(editionDirectory, filename), "utf8"),
  ) as Pick<Edition, "date" | "articles">));
  return editions.flatMap((published) => (published.articles ?? []).map((article) => ({
    date: published.date,
    title: article.title,
    topics: article.topics,
    kind: article.kind,
    placement: article.placement,
  })));
}

function trackPromptPath(root: string, prompt: string): string {
  return resolve(root, prompt.includes("/") ? prompt : `prompts/tracks/${prompt}`);
}

export function activeBetaWindows(date: string, releases: Edition["releases"], cycles: ReleaseCycle[]): ActiveBetaWindow[] {
  return cycles.flatMap((cycle) => {
    const release = releases.find((event) => event.product === cycle.product && event.kind === "Release" && event.date >= date);
    if (!release) return [];
    const betaStart = daysBefore(release.date, cycle.beta_days_before).slice(0, 10);
    return betaStart <= date && date < release.date ? [{ product: cycle.product, betaStart, releaseDate: release.date }] : [];
  });
}

function resolveArticles(
  raw: EditorArticle[],
  records: StoredPullRequest[],
  contentRecords: StoredContent[] = [],
  mandatoryLeadSourceIds: string[] = [],
  roadmapRecords: RoadmapSnapshot[] = [],
  cachedProfiles: ContributorProfile[] = [],
): Article[] {
  const byId = new Map(records.filter((record) => !isHacsIndexAddition(record)).map((record) => [String(record.id), record]));
  const contentById = new Map(contentRecords.map((record) => [record.id, record]));
  const roadmapById = new Map(queryRoadmap(roadmapRecords, { includeBaseline: true, includeRemoved: true, limit: Number.MAX_SAFE_INTEGER }).map((record) => [record.id, record]));
  const profilesByLogin = new Map([
    ...records.flatMap((record) => record.authorProfile ? [record.authorProfile] : []),
    ...cachedProfiles,
  ].map((profile) => [profile.login.toLowerCase(), profile]));
  const seen = new Set<string>();
  const articles: Article[] = [];
  for (const draft of raw) {
    const sources: ArticleSource[] = [...new Set(draft.pullRequestIds)].flatMap((id) => {
      const record = byId.get(String(id));
      return record ? [{ id: String(record.id), title: record.title, url: record.url, repository: record.repository }] : [];
    });
    const externalSources: ArticleExternalSource[] = [...new Set(draft.contentSourceIds ?? [])].flatMap((id) => {
      const record = contentById.get(String(id));
      return record ? [{
        id: record.id,
        title: record.title,
        url: record.url,
        publisher: record.source,
        publishedAt: record.publishedAt,
        kind: record.kind,
      }] : [];
    });
    for (const id of new Set(draft.roadmapSourceIds ?? [])) {
      const record = roadmapById.get(id);
      externalSources.push(resolveRoadmapSource(id, record));
    }
    if (sources.length === 0 && externalSources.length === 0) continue;
    if (sources.length === 0 && externalSources.every((source) => source.kind === "external_coverage")) continue;
    const allowedMedia = new Set([
      ...sources.flatMap((source) => byId.get(source.id)?.mediaUrls ?? []),
      ...externalSources.flatMap((source) => contentById.get(source.id)?.mediaUrls ?? []),
      ...externalSources.flatMap((source) => {
        const record = roadmapById.get(source.id);
        return record ? roadmapMediaUrls(record) : [];
      }),
    ]);
    const media: ArticleMedia[] = draft.media.flatMap((item) => allowedMedia.has(item.url) ? [{
      type: item.type,
      url: item.url,
      alt: item.alt,
      caption: nullable(item.caption),
      poster: item.poster && allowedMedia.has(item.poster) ? item.poster : undefined,
    }] : []);
    const allSourceIds = [...sources.map((source) => source.id), ...externalSources.map((source) => source.id)];
    const id = draft.id.trim() || `article-${allSourceIds.join("-")}`;
    if (seen.has(id)) continue;
    seen.add(id);
    const sourceRecords = sources.flatMap((source) => {
      const record = byId.get(source.id);
      return record ? [record] : [];
    });
    const uniqueLogins = (logins: string[]): string[] => {
      const seenLogins = new Set<string>();
      return logins.filter((login) => {
        const key = login.toLowerCase();
        if (seenLogins.has(key)) return false;
        seenLogins.add(key);
        return true;
      });
    };
    const roadmapPeople = new Map((draft.roadmapSourceIds ?? []).flatMap((sourceId) => {
      const record = roadmapById.get(sourceId);
      return record ? [
        ...(record.author ? [record.author] : []),
        ...record.comments.flatMap((comment) => comment.author ? [{ login: comment.author, name: comment.authorName ?? null }] : []),
      ] : [];
    }).map((person) => [person.login.toLowerCase(), person]));
    // Participation is evidence of identity, not an automatic byline: the editor
    // selects the people whose work this particular roadmap story describes.
    const roadmapContributors = (draft.contributors ?? []).flatMap((login) => {
      const person = roadmapPeople.get(login.toLowerCase());
      return person ? [person.login] : [];
    });
    const contentAuthorProfiles = new Map(externalSources.flatMap((source) => {
      const record = contentById.get(source.id);
      return record?.kind === "official_post" && record.authorProfile ? [record.authorProfile] : [];
    }).map((profile) => [profile.login.toLowerCase(), profile]));
    const contributors = uniqueLogins([
      ...sourceRecords.map((record) => creditedPullRequestAuthor(record.author)),
      ...[...contentAuthorProfiles.values()].map((profile) => profile.login),
      ...roadmapContributors,
    ].filter((login) => login.toLowerCase() !== "ghost" && !isBotLogin(login)));
    const contributorProfiles = contributors.flatMap((login) => {
      const profile = contentAuthorProfiles.get(login.toLowerCase()) ?? profilesByLogin.get(login.toLowerCase());
      return profile ? [{
        login: profile.login,
        name: profile.name ?? roadmapPeople.get(login.toLowerCase())?.name ?? null,
        avatarUrl: profile.avatarUrl,
        profileUrl: profile.profileUrl,
      }] : [];
    });
    const humanCredits = (field: "reviewers" | "approvers"): string[] => uniqueLogins(sourceRecords.flatMap((record) => {
      const author = creditedPullRequestAuthor(record.author).toLowerCase();
      return record[field].filter((login) => !isBotLogin(login) && login.toLowerCase() !== author);
    }));
    const reviewers = humanCredits("reviewers");
    const approvers = humanCredits("approvers");
    const reviewerProfiles = uniqueLogins([...reviewers, ...approvers]).flatMap((login) => {
      const profile = profilesByLogin.get(login.toLowerCase());
      return profile ? [{ login: profile.login, name: profile.name, avatarUrl: profile.avatarUrl, profileUrl: profile.profileUrl }] : [];
    });
    articles.push({
      id,
      title: draft.title.trim(),
      dek: draft.dek.trim(),
      body: draft.body.map((paragraph) => paragraph.trim()).filter(Boolean),
      kind: draft.kind,
      placement: draft.placement,
      ...(draft.frontPage === false ? { frontPage: false } : {}),
      score: Math.max(0, Math.min(100, draft.score)),
      contributors,
      contributorProfiles,
      reviewers,
      approvers,
      reviewerProfiles,
      topics: [...new Set(draft.topics.map((item) => item.trim()).filter(Boolean))],
      continuity: nullable(draft.continuity),
      pullRequests: sources,
      externalSources,
      media,
    });
  }
  const mandatoryIds = [...new Set(mandatoryLeadSourceIds)];
  const mandatoryArticles = mandatoryIds.map((id) => articles.find((article) =>
    article.kind === "daily" && article.externalSources?.some((source) => source.id === id),
  ));
  const missingMandatoryIds = mandatoryIds.filter((_id, index) => !mandatoryArticles[index]);
  if (missingMandatoryIds.length > 0) {
    throw new Error(`Release-day editorial plan omitted mandatory official source${missingMandatoryIds.length === 1 ? "" : "s"}: ${missingMandatoryIds.join(", ")}`);
  }

  for (const article of mandatoryArticles) if (article) article.frontPage = true;
  const daily = articles.filter((article) => article.kind === "daily" && article.frontPage !== false).sort((a, b) => b.score - a.score);
  if (daily.length > 0) {
    const chosenLead = mandatoryArticles[0] ?? daily.find((article) => article.placement === "lead") ?? daily[0];
    for (const article of daily) if (article.placement === "lead" && article !== chosenLead) article.placement = "feature";
    chosenLead.placement = "lead";
  }
  return articles.sort((a, b) => ({ lead: 0, feature: 1, brief: 2 })[a.placement] - ({ lead: 0, feature: 1, brief: 2 })[b.placement] || b.score - a.score);
}

function resolveRoadmapSource(id: string, record: RoadmapSnapshot | undefined): ArticleExternalSource {
  if (!record || record.type !== "Issue" || record.status?.toLowerCase() === "draft" || !record.url || !/^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+$/.test(record.url)) {
    throw new Error(`Roadmap source ${id} is missing, draft, or lacks a public issue URL.`);
  }
  return {
    id: record.id, title: record.title, url: record.url, publisher: "Open Home Foundation Roadmap",
    publishedAt: record.contentCreatedAt ?? undefined, kind: "roadmap", status: record.status, observedAt: record.observedAt,
  };
}

function resolveRoadmapUpdates(raw: RoadmapUpdatePlan[], records: RoadmapSnapshot[], articles: Article[] = []): RoadmapUpdate[] {
  const byId = new Map(queryRoadmap(records, { includeBaseline: true, includeRemoved: true, limit: Number.MAX_SAFE_INTEGER }).map((record) => [record.id, record]));
  const seen = new Set<string>();
  return raw.map((draft) => {
    if (!draft.id?.trim() || seen.has(draft.id.trim()) || !draft.title?.trim() || !draft.summary?.trim()) {
      throw new Error("Roadmap updates require unique IDs, titles, and summaries.");
    }
    seen.add(draft.id.trim());
    if (!Array.isArray(draft.roadmapSourceIds) || draft.roadmapSourceIds.length === 0) throw new Error(`Roadmap update ${draft.id} needs public roadmap evidence.`);
    const sources = [...new Set(draft.roadmapSourceIds)].map((id) => resolveRoadmapSource(id, byId.get(id)));
    const articleId = nullable(draft.articleId);
    if (articleId) {
      const article = articles.find((item) => item.id === articleId);
      if (!article || !article.externalSources?.some((source) => sources.some((item) => item.id === source.id))) {
        throw new Error(`Roadmap update ${draft.id} references a missing or unrelated article ${articleId}.`);
      }
    }
    return { id: draft.id.trim(), title: draft.title.trim(), summary: draft.summary.trim(), sources, ...(articleId ? { articleId } : {}) };
  });
}

function releasePreviewContent(preview: ReleasePreview): StoredContent {
  const sourceId = `release-preview:${preview.id}`;
  return {
    schemaVersion: 1,
    revision: 1,
    firstSeenAt: preview.fetchedAt,
    storedAt: preview.fetchedAt,
    id: sourceId,
    kind: "official_post",
    source: `${preview.product} release notes`,
    title: preview.title,
    url: preview.url,
    publishedAt: new Date(`${preview.releaseDate.slice(0, 10)}T00:00:00Z`).toISOString(),
    updatedAt: preview.fetchedAt,
    author: preview.product,
    body: preview.body,
    mediaUrls: preview.mediaUrls,
  };
}

function majorMinorVersion(value: string): string | undefined {
  const match = value.match(/(?:^|[^0-9])(\d{4})\.(\d{1,2})(?:\.|[^0-9]|$)/);
  return match ? `${Number(match[1])}.${Number(match[2])}` : undefined;
}

function releasePreviewStatus(preview: ReleasePreview, releases: Edition["landedReleases"]): "released" | "due_today" {
  const released = (releases ?? []).some((release) => release.channel === "stable"
    && release.product === preview.product
    && majorMinorVersion(`${release.tag} ${release.name}`) === majorMinorVersion(preview.version));
  return released ? "released" : "due_today";
}

export async function runEditorial(options: EditorialOptions): Promise<Article[]> {
  const fetcher = options.fetcher ?? fetch;
  const config = YAML.parse(await readFile(resolve(options.root, "data/sources.yaml"), "utf8")) as {
    ai: AiConfig;
    organizations: Array<{ slug: string; name: string }>;
    editorial_tracks?: EditorialTrackConfig[];
    feed_sources?: FeedSourceConfig[];
    release_cycles: ReleaseCycle[];
    event_horizon_days?: number;
    confirmed_events?: ReleaseEvent[];
  };
  const model = options.modelOverride ?? config.ai.model;
  const edition = JSON.parse(await readFile(options.editionPath, "utf8")) as Edition;
  const history = await readPullRequestStore(resolve(options.root, "data/prs"));
  const editorialHistory = history.filter((record) => !isHacsIndexAddition(record));
  const contentHistory = await readContentStore(resolve(options.root, "data/content"));
  const roadmapHistory = await readRoadmapStore(resolve(options.root, "data/roadmap"), { history: true });
  const roadmap = roadmapEditorialContext(roadmapHistory, edition);
  const roadmapInput = {
    roadmapChanges: roadmap.changes.map(compactRoadmapRecord),
    roadmapContext: roadmap.context.map(roadmapContextSummary),
    roadmapBaselineOnly: roadmap.baselineOnly,
    roadmapObservedThrough: roadmap.cutoff,
    roadmapRecentOpportunities: roadmap.context
      .filter((record) => record.contentCreatedAt >= edition.windowStart && record.contentCreatedAt <= roadmap.cutoff)
      .map(compactRoadmapRecord),
    roadmapRecentDiscussion: roadmap.context.flatMap((record) => {
      const comments = record.comments.filter((comment) => comment.updatedAt >= edition.windowStart && comment.updatedAt <= roadmap.cutoff);
      return comments.length ? [{ id: record.id, title: record.title, status: record.status, comments: comments.map((comment) => ({ ...comment, body: comment.body.slice(0, 1_200) })) }] : [];
    }),
  };
  const scheduledReleaseProducts = edition.releases
    .filter((event) => event.kind === "Release" && event.date === edition.date)
    .map((event) => event.product);
  const releasePreviews = (edition.releasePreviews ?? []).filter((preview) =>
    preview.releaseDate.slice(0, 10) === edition.date && scheduledReleaseProducts.includes(preview.product),
  );
  const missingReleasePreviews = scheduledReleaseProducts.filter((product) =>
    !releasePreviews.some((preview) => preview.product === product),
  );
  if (missingReleasePreviews.length > 0) {
    throw new Error(`Scheduled release day is missing an official preview for: ${missingReleasePreviews.join(", ")}`);
  }
  const releaseContent = releasePreviews.map(releasePreviewContent);
  const allContentHistory = [...contentHistory, ...releaseContent];
  const current = queryPullRequests(editorialHistory, { since: edition.windowStart, before: edition.windowEnd, limit: 10_000 }).filter((record) => !record.isDependency);
  const currentContent = queryContent(contentHistory, { since: edition.windowStart, before: edition.windowEnd, limit: 10_000 });
  const recentPublishedArticles = await loadRecentPublishedArticles(dirname(options.editionPath), edition.date, 14);
  const releaseDay = releasePreviews.map((preview, index) => ({
    product: preview.product,
    version: preview.version,
    releaseDate: preview.releaseDate.slice(0, 10),
    status: releasePreviewStatus(preview, edition.landedReleases),
    sourceId: releaseContent[index].id,
    contentHash: preview.contentHash,
  }));
  const releaseContext = {
    landedReleases: edition.landedReleases ?? [],
    upcomingEvents: edition.releases,
    activeBetas: activeBetaWindows(edition.date, edition.releases, config.release_cycles),
    cycles: config.release_cycles,
    releaseDay,
  };
  const eventHorizonDays = config.event_horizon_days ?? 90;
  const officialCalendarSources = calendarEventCandidates(contentHistory, edition.date, eventHorizonDays).map(({ source, dates }) => ({
    ...compactContentRecord(source, 6_000),
    evidencedDates: dates,
  }));

  const tonePrompt = await readFile(resolve(options.root, "prompts/tone.md"), "utf8");
  const reporterPrompt = `${tonePrompt}\n\n${await readFile(resolve(options.root, "prompts/reporter.md"), "utf8")}`;
  const weeklyPrompt = await readFile(resolve(options.root, "prompts/weekly-recap.md"), "utf8");
  const releaseDayPrompt = releaseDay.length > 0 ? await readFile(resolve(options.root, "prompts/release-day.md"), "utf8") : "";
  const editorPrompt = `${tonePrompt}\n\n${await readFile(resolve(options.root, "prompts/editor.md"), "utf8")}`;
  const beats = [...Map.groupBy(current, (record) => record.organization).entries()].map(([beat, records]) => ({
    kind: "beat" as const,
    name: beat,
    records,
    contentRecords: currentContent.filter((record) => (config.feed_sources ?? []).some((source) => source.enabled !== false && source.name === record.source && source.desk === beat)),
  }));
  if (currentContent.length > 0) beats.push({
    kind: "beat" as const,
    name: "Official posts and external coverage",
    records: [],
    contentRecords: currentContent,
  });
  const tracks = (config.editorial_tracks ?? []).filter((track) => track.enabled !== false).map((track) => ({
    kind: "track" as const,
    name: track.name,
    track,
    records: current,
    contentRecords: track.slug === "releases" ? [...currentContent, ...releaseContent] : currentContent,
  }));
  const reporterWork = mapConcurrent([...beats, ...tracks], config.ai.max_parallel_reporters, async (assignment) => {
    let specificPrompt = "";
    if (assignment.kind === "track") {
      specificPrompt = await readFile(trackPromptPath(options.root, assignment.track.prompt), "utf8");
    } else if (assignment.name === "Official posts and external coverage") {
      specificPrompt = await readFile(resolve(options.root, "prompts/beats/external-coverage.md"), "utf8");
    } else {
      const organization = config.organizations.find((item) => item.name === assignment.name);
      if (organization) {
        try {
          specificPrompt = await readFile(resolve(options.root, "prompts/beats", `${organization.slug.toLowerCase()}.md`), "utf8");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
    }
    const pullRequests = assignment.records.map(compactRecord);
    const contentItems = assignment.contentRecords.map(compactContentRecord);
    return runReporter(
      fetcher,
      options.apiKey,
      model,
      config.ai.reasoning_effort,
      specificPrompt ? `${reporterPrompt}\n\n${specificPrompt}` : reporterPrompt,
      {
        edition: { date: edition.date, windowStart: edition.windowStart, windowEnd: edition.windowEnd },
        beat: assignment.name,
        editorialTrack: assignment.kind === "track" ? { slug: assignment.track.slug, name: assignment.track.name } : null,
        recentPublishedArticles,
        releaseContext,
        pullRequests,
        contentItems,
        ...roadmapInput,
      },
      editorialHistory,
      allContentHistory,
      config.ai.max_history_queries_per_reporter,
      roadmapHistory.filter((record) => record.observedAt <= roadmap.cutoff),
    );
  });
  const releaseWork = releaseDay.length > 0 ? runReporter(
    fetcher,
    options.apiKey,
    model,
    config.ai.reasoning_effort,
    `${reporterPrompt}\n\n${releaseDayPrompt}`,
    {
      edition: { date: edition.date, windowStart: edition.windowStart, windowEnd: edition.windowEnd },
      beat: "release day headline",
      editorialTrack: { slug: "release-day", name: "Release day headline" },
      recentPublishedArticles,
      releaseContext,
      pullRequests: current.map(compactRecord),
      contentItems: releaseContent.map((record) => compactContentRecord(record, 12_000)),
      ...roadmapInput,
    },
    editorialHistory,
    allContentHistory,
    config.ai.max_history_queries_per_reporter,
    roadmapHistory.filter((record) => record.observedAt <= roadmap.cutoff),
  ) : Promise.resolve([]);
  const [reporterResults, releaseProposals] = await Promise.all([reporterWork, releaseWork]);
  const proposals = reporterResults.flat();
  proposals.push(...releaseProposals);

  if (monday(edition.date)) {
    const recap = recapBounds(edition.date, edition.timezone);
    const weeklyRecords = queryPullRequests(editorialHistory, { since: recap.start, before: recap.end, limit: 10_000 }).filter((record) => !record.isDependency);
    if (weeklyRecords.length > 0) {
      proposals.push(...await runReporter(
        fetcher,
        options.apiKey,
        model,
        config.ai.reasoning_effort,
        `${reporterPrompt}\n\n${weeklyPrompt}`,
        {
          edition: { date: edition.date, recapStart: recap.start, recapEnd: recap.end },
          beat: "weekly recap",
          recentPublishedArticles,
          releaseContext,
          pullRequests: weeklyRecords.map(compactRecord),
          contentItems: queryContent(contentHistory, { since: recap.start, before: recap.end, limit: 10_000 }).map(compactContentRecord),
          ...roadmapInput,
        },
        editorialHistory,
        allContentHistory,
        config.ai.max_history_queries_per_reporter,
        roadmapHistory.filter((record) => record.observedAt <= roadmap.cutoff),
      ));
    }
  }

  if (proposals.length === 0 && releaseDay.length > 0) {
    throw new Error("Release-day reporter returned no headline proposal.");
  }
  if (proposals.length === 0 && officialCalendarSources.length === 0) {
    return [];
  }

  const editorResponse = await apiRequest(fetcher, options.apiKey, {
    model,
    instructions: editorPrompt,
    input: JSON.stringify({
      edition: { date: edition.date, stats: edition.stats, isMonday: monday(edition.date) },
      recentPublishedArticles,
      releaseContext,
      officialCalendarSources,
      ...roadmapInput,
      proposals,
    }),
    reasoning: { effort: config.ai.reasoning_effort },
    text: { format: { type: "json_schema", name: "ohf_newspaper_plan", strict: true, schema: editorSchema } },
    metadata: { publication: "ohf-daily", stage: "editor" },
  });
  if (!editorResponse.output_text) throw new Error("Editor returned no structured newspaper plan.");
  const raw = JSON.parse(editorResponse.output_text) as { articles: EditorArticle[]; events: EditorialEventPlan[]; roadmapUpdates?: RoadmapUpdatePlan[] };
  const contributorCache = await loadContributorCache(resolve(options.root, "data/cache/contributors.json"));
  const articles = resolveArticles(raw.articles, editorialHistory, allContentHistory, releaseDay.map((release) => release.sourceId), roadmap.context, Object.values(contributorCache.profiles));
  const events = resolveEditorialEvents(raw.events, contentHistory, edition.date, eventHorizonDays, config.confirmed_events);
  edition.articles = articles;
  edition.landedReleases = linkReleasePosts(edition.landedReleases ?? [], contentHistory, edition.windowEnd);
  edition.publishedPosts = publishedPostsForWindow(contentHistory, edition.windowStart, edition.windowEnd);
  edition.roadmapUpdates = resolveRoadmapUpdates(raw.roadmapUpdates ?? [], roadmap.context, articles);
  edition.releases = [...edition.releases.filter((event) => event.kind !== "Event"), ...events]
    .sort((left, right) => left.date.localeCompare(right.date));
  edition.notes = [...(edition.notes ?? []), `AI editorial plan generated with ${model} from auditable local prompts, ${editorialHistory.length} editorially eligible stored pull requests, ${contentHistory.length} stored posts or coverage items, and ${releaseContent.length} release-day preview${releaseContent.length === 1 ? "" : "s"}.`];
  await writeFile(options.editionPath, `${JSON.stringify(edition, null, 2)}\n`);
  return articles;
}

export const editorialInternals = { monday, daysBefore, recapBounds, resolveArticles, resolveRoadmapUpdates, resolveEditorialEvents, calendarEventCandidates, releasePreviewContent, releasePreviewStatus, historyQueryFromArguments, contentQueryFromArguments, roadmapQueryFromArguments, compactRecord, compactContentRecord, compactRoadmapRecord, roadmapEditorialContext, loadRecentPublishedArticles, activeBetaWindows };

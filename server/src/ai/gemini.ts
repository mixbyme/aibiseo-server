import { addUsage, ZERO_USAGE, type ChatRequest, type ModelSpec, type Provider, type StopReason, type StreamEvent, type ToolDef, type Usage } from './types.js';

/**
 * Google Gemini (Gemini API, generativelanguage.googleapis.com).
 * SDK 없이 REST + SSE 로 부른다. 키는 서버에만 있고 헤더(x-goog-api-key)로만 보낸다(주소에 넣지 않는다).
 */
const BASE = 'https://generativelanguage.googleapis.com/v1beta';
const MAX_TOOL_STEPS = 4;
/** Gemini 는 생각(thinking) 토큰도 출력 한도에 포함되므로 넉넉히 준다. */
const MIN_OUTPUT_TOKENS = 8192;

interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
  inlineData?: { mimeType: string; data: string };
}
interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}
interface GeminiChunk {
  candidates?: { content?: { parts?: GeminiPart[] }; finishReason?: string }[];
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    cachedContentTokenCount?: number;
    thoughtsTokenCount?: number;
  };
  modelVersion?: string;
  error?: { code?: number; message?: string; status?: string };
}

export class GeminiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'GeminiError';
  }
}

/** 이 키로 쓸 수 있는 Flash 모델 중 가장 새 버전을 고른다(이름에 lite·preview·tts 등이 붙은 것은 뺀다). */
export function pickFlashModel(names: string[]): string | null {
  const flash = names
    .map((n) => n.replace(/^models\//, ''))
    .map((n) => ({ n, m: /^gemini-(\d+(?:\.\d+)?)-flash$/.exec(n) }))
    .filter((x): x is { n: string; m: RegExpExecArray } => x.m !== null)
    .sort((a, b) => Number(b.m[1]) - Number(a.m[1]));
  return flash[0]?.n ?? null;
}

/** 자동 선택 순서: 최신 Flash → 그다음 Flash들 → Flash-Lite (붐빌 때 다음 모델로 넘어가기 위함). */
export function rankFlashModels(names: string[]): string[] {
  const clean = names.map((n) => n.replace(/^models\//, ''));
  const byVersion = (re: RegExp) =>
    clean
      .map((n) => ({ n, m: re.exec(n) }))
      .filter((x): x is { n: string; m: RegExpExecArray } => x.m !== null)
      .sort((a, b) => Number(b.m[1]) - Number(a.m[1]))
      .map((x) => x.n);
  // 최신 Flash 3개 + 가벼운 Flash Lite 2개(무료 사용량이 따로라 Flash 가 막혀도 답할 수 있다).
  return [...byVersion(/^gemini-(\d+(?:\.\d+)?)-flash$/).slice(0, 3), ...byVersion(/^gemini-(\d+(?:\.\d+)?)-flash-lite$/).slice(0, 2)];
}

/** 잠깐 붐비거나(503) 너무 잦은 요청(429)·일시 오류(500)는 조금 기다렸다 다시 하면 되는 경우가 많다. */
const RETRYABLE = new Set([429, 500, 503]);
/** 하루·분당 무료 사용량을 다 쓴 429: 기다려도 안 풀리므로 바로 다음 모델로 넘어가고 한동안 건너뛴다. */
const isQuota = (status: number, message: string) => status === 429 && /quota|exceeded/i.test(message);
const QUOTA_COOLDOWN_MS = 15 * 60 * 1000;
/** 붐비는(503·무응답) 모델은 거절하는 데만 5~11초가 걸린다. 잠시 건너뛰어 다음 질문이 또 기다리지 않게 한다. */
const BUSY_COOLDOWN_MS = 3 * 60 * 1000;
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(t), reject(signal.reason)), { once: true });
  });

export async function listGeminiModels(apiKey: string, fetchImpl: typeof fetch = fetch): Promise<string[]> {
  const out: string[] = [];
  let pageToken = '';
  for (let i = 0; i < 10; i++) {
    const res = await fetchImpl(`${BASE}/models?pageSize=200${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`, {
      headers: { 'x-goog-api-key': apiKey },
    });
    if (!res.ok) throw new GeminiError(`Gemini 모델 목록 실패 (${res.status})`, res.status);
    const body = (await res.json()) as { models?: { name: string; supportedGenerationMethods?: string[] }[]; nextPageToken?: string };
    for (const m of body.models ?? []) {
      if (m.supportedGenerationMethods?.includes('generateContent')) out.push(m.name);
    }
    if (!body.nextPageToken) break;
    pageToken = body.nextPageToken;
  }
  return out;
}

/** 도구 입력 스키마를 Gemini 가 받는 형식(OpenAPI 부분 집합)으로 줄인다. */
function toGeminiSchema(schema: unknown): unknown {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map(toGeminiSchema);
  const keep = ['type', 'description', 'properties', 'required', 'enum', 'items', 'nullable', 'format'];
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (!keep.includes(k)) continue;
    if (k === 'properties' && v && typeof v === 'object') {
      out[k] = Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([pk, pv]) => [pk, toGeminiSchema(pv)]));
    } else if (k === 'items') {
      out[k] = toGeminiSchema(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export const GEMINI_AUTO = 'gemini-auto';

export class GeminiProvider implements Provider {
  readonly name = 'gemini' as const;
  private autoModel: Promise<string> | null = null;
  private autoList: Promise<string[]> | null = null;
  /** 사용량을 다 쓴 모델 → 다시 써 볼 시각 */
  private readonly exhausted = new Map<string, number>();
  /** 그중 무료 사용량을 다 쓴 것(붐비는 것과 달리 다시 보내도 소용없다) */
  private readonly quotaOut = new Map<string, number>();
  private readonly now: () => number = Date.now;

  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
    /** 다시 시도 전 기다리는 시간(ms). 테스트에서 0 으로 줄인다. */
    private readonly retryDelays: number[] = [1200, 3500],
    /** 응답 머리를 기다리는 최대 시간(ms). 다른 모델이 남아 있을 때의 값이다. */
    private readonly headerTimeoutMs = 6_000,
    /** 더 넘어갈 모델이 없어 같은 모델에 다시 보낼 때는 이만큼 기다린다(ms) */
    private readonly lastModelTimeoutMs = 20_000,
  ) {}

  /** 이번 요청에서 차례로 시도할 모델들. 자동이면 붐빌 때 넘어갈 다음 Flash 들도 함께. */
  private async modelsFor(model: string, fast = false): Promise<string[]> {
    if (model !== GEMINI_AUTO) return [model];
    const first = await this.resolveModel(model);
    this.autoList ??= listGeminiModels(this.apiKey, this.fetchImpl).then(rankFlashModels);
    this.autoList.catch(() => {
      this.autoList = null;
    });
    const rest = await this.autoList.catch(() => [] as string[]);
    let all = [first, ...rest.filter((m) => m !== first)];
    const t = this.now();
    if (fast) {
      // 빠른 답은 1초 안팎으로 답하는 Flash Lite 를 먼저, 큰 모델은 하나만 거치고,
      // 모두 붐비면 가장 빠른 모델에 한 번 더(이번에는 넉넉히 기다려) 보낸다.
      const lites = all.filter((m) => m.endsWith('-lite') && (this.quotaOut.get(m) ?? 0) <= t);
      if (lites.length) {
        const busy = (m: string) => (this.exhausted.get(m) ?? 0) > t;
        const order = [...lites.filter((m) => !busy(m)), ...lites.filter(busy)];
        const big = all.filter((m) => !m.endsWith('-lite') && !busy(m)).slice(0, 1);
        return [...order, ...big, order[0]!];
      }
      all = [...all.filter((m) => m.endsWith('-lite')), ...all.filter((m) => !m.endsWith('-lite'))];
    }
    // 사용량을 다 쓴 모델은 뒤로 미룬다(모두 다 썼으면 그래도 순서대로 시도).
    const ready = all.filter((m) => (this.exhausted.get(m) ?? 0) <= t);
    return [...ready, ...all.filter((m) => !ready.includes(m))];
  }

  /** 'gemini-auto' 면 키로 쓸 수 있는 최신 Flash 모델 이름을 한 번 찾아 기억한다. */
  resolveModel(model: string): Promise<string> {
    if (model !== GEMINI_AUTO) return Promise.resolve(model);
    this.autoModel ??= listGeminiModels(this.apiKey, this.fetchImpl).then((names) => {
      const picked = pickFlashModel(names);
      if (!picked) throw new GeminiError('이 키로 쓸 수 있는 Gemini Flash 모델이 없어요', 404);
      return picked;
    });
    this.autoModel.catch(() => {
      this.autoModel = null; // 실패하면 다음 요청 때 다시 찾는다
    });
    return this.autoModel;
  }

  async *stream(spec: ModelSpec, req: ChatRequest, signal: AbortSignal, tools: ToolDef[] = []): AsyncIterable<StreamEvent> {
    let models = await this.modelsFor(spec.model, req.fast);
    spec = { ...spec, model: models[0]! };
    const contents: GeminiContent[] = req.messages.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] }));
    // 사진·파일은 마지막 사용자 메시지에 붙인다(이번 답변에만 쓰고 저장하지 않는다).
    const lastUser = [...contents].reverse().find((c) => c.role === 'user');
    if (lastUser && req.attachments?.length) {
      lastUser.parts = [...req.attachments.map((a) => ({ inlineData: { mimeType: a.mime, data: a.data } })), ...lastUser.parts];
    }
    let usage: Usage = ZERO_USAGE;
    let model = spec.model;
    let wroteText = false;

    for (let step = 0; step < MAX_TOOL_STEPS; step++) {
      const body = JSON.stringify({
          systemInstruction: { parts: [{ text: req.system }] },
          contents,
          ...(tools.length
            ? { tools: [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parameters: toGeminiSchema(t.inputSchema) })) }] }
            : {}),
          generationConfig: { maxOutputTokens: Math.max(spec.maxTokens, MIN_OUTPUT_TOKENS) },
        });
      // 이 단계의 요청은 아직 아무 글도 내보내기 전이라 다시 보내도 안전하다.
      // 붐비면 잠깐 기다렸다 다시, 그래도 안 되면(첫 단계에서만) 다음 Flash 모델로 바꾼다.
      let res: Response | null = null;
      let streamSignal: AbortSignal = signal;
      let lastError: GeminiError | null = null;
      const tryCount = step === 0 ? models.length : 1;
      outer: for (let mi = 0; mi < tryCount; mi++) {
        if (step === 0) spec = { ...spec, model: models[mi]! };
        const hasNext = mi < tryCount - 1;
        for (let attempt = 0; attempt <= this.retryDelays.length; attempt++) {
          // 멈춘 듯 늦은 것이면 바로, 붐비는 것이면 잠깐 쉬었다가 다시 보낸다.
          if (attempt > 0 && lastError?.status !== 504) await sleep(this.retryDelays[attempt - 1]!, signal);
          // 응답 머리가 너무 늦으면(무료 모델이 멈춘 듯 붐빌 때) 기다리지 않고 다음 모델로.
          const ac = new AbortController();
          const onAbort = () => ac.abort(signal.reason);
          signal.addEventListener('abort', onAbort, { once: true });
          const timer = setTimeout(() => ac.abort(new GeminiError('응답이 너무 늦어요', 504)), attempt === 0 ? (req.fast && hasNext ? this.headerTimeoutMs / 2 : this.headerTimeoutMs) : Math.max(this.headerTimeoutMs, this.lastModelTimeoutMs));
          let r: Response;
          try {
            r = await this.fetchImpl(`${BASE}/models/${encodeURIComponent(spec.model)}:streamGenerateContent?alt=sse`, {
              method: 'POST',
              headers: { 'content-type': 'application/json', 'x-goog-api-key': this.apiKey },
              body,
              signal: ac.signal,
            });
          } catch (e) {
            clearTimeout(timer);
            signal.removeEventListener('abort', onAbort);
            if (signal.aborted) throw e;
            lastError = e instanceof GeminiError ? e : ac.signal.reason instanceof GeminiError ? ac.signal.reason : new GeminiError('Gemini 에 연결하지 못했어요', 503);
            if (hasNext) {
              this.exhausted.set(spec.model, this.now() + BUSY_COOLDOWN_MS);
              continue outer;
            }
            continue;
          }
          clearTimeout(timer);
          if (r.ok && r.body) {
            res = r;
            streamSignal = ac.signal;
            break outer;
          }
          signal.removeEventListener('abort', onAbort);
          const text = await r.text().catch(() => '');
          let message = `Gemini 오류 (${r.status})`;
          try {
            message = (JSON.parse(text) as GeminiChunk).error?.message ?? message;
          } catch {
            /* 본문이 JSON 이 아님 */
          }
          lastError = new GeminiError(message, r.status);
          if (isQuota(r.status, message)) {
            this.exhausted.set(spec.model, this.now() + QUOTA_COOLDOWN_MS);
            this.quotaOut.set(spec.model, this.now() + QUOTA_COOLDOWN_MS);
            continue outer; // 기다리지 않고 바로 다음 모델
          }
          if (r.status === 404 && hasNext) {
            this.exhausted.set(spec.model, this.now() + 24 * 3600 * 1000); // 이 키로는 못 쓰는 모델
            continue outer;
          }
          if (!RETRYABLE.has(r.status)) throw lastError;
          if (hasNext) this.exhausted.set(spec.model, this.now() + BUSY_COOLDOWN_MS);
          if (hasNext) continue outer; // 다른 모델이 남아 있으면 기다리지 않고 바로 넘어간다
        }
      }
      if (!res?.body) throw lastError ?? new GeminiError('Gemini 오류', 500);
      models = [spec.model];

      // 이번 단계에서 모델이 낸 부분들(생각 서명 포함)을 그대로 모아 두어야 도구 결과 뒤에 이어서 답할 수 있다.
      const modelParts: GeminiPart[] = [];
      const calls: { name: string; args: Record<string, unknown> }[] = [];
      let finishReason = '';
      let stepUsage: Usage = ZERO_USAGE;
      let stepText = false;

      for await (const chunk of sseJson(res.body, streamSignal)) {
        if (chunk.error) throw new GeminiError(chunk.error.message ?? 'Gemini 오류', chunk.error.code ?? 500);
        if (chunk.modelVersion) model = chunk.modelVersion;
        const cand = chunk.candidates?.[0];
        for (const part of cand?.content?.parts ?? []) {
          modelParts.push(part);
          if (part.functionCall) {
            calls.push({ name: part.functionCall.name, args: part.functionCall.args ?? {} });
          } else if (part.text && !part.thought) {
            if (!stepText && wroteText) yield { type: 'text', text: '\n\n' };
            stepText = true;
            wroteText = true;
            yield { type: 'text', text: part.text };
          }
        }
        if (cand?.finishReason) finishReason = cand.finishReason;
        const u = chunk.usageMetadata;
        if (u) {
          const cached = u.cachedContentTokenCount ?? 0;
          // 마지막 조각의 값이 누적값이므로 덮어쓴다.
          stepUsage = {
            inputTokens: Math.max(0, (u.promptTokenCount ?? 0) - cached),
            outputTokens: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0),
            cacheReadTokens: cached,
            cacheWriteTokens: 0,
          };
        }
      }
      usage = addUsage(usage, stepUsage);

      if (calls.length === 0 || tools.length === 0) {
        const stopReason: StopReason =
          finishReason === 'MAX_TOKENS' ? 'max_tokens' : ['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII'].includes(finishReason) ? 'refusal' : 'end';
        yield { type: 'done', stopReason, model, usage };
        return;
      }

      contents.push({ role: 'model', parts: modelParts });
      const responses: GeminiPart[] = [];
      const replies: (string | undefined)[] = [];
      for (const call of calls) {
        const tool = tools.find((t) => t.name === call.name);
        const out = tool
          ? await tool.run(call.args).catch(() => ({ result: '도구 실행 중 오류가 났다.', isError: true as const, action: undefined, reply: undefined }))
          : { result: `알 수 없는 도구: ${call.name}`, isError: true as const, action: undefined, reply: undefined };
        if (out.action) yield { type: 'action', action: out.action };
        replies.push(out.isError ? undefined : out.reply);
        responses.push({ functionResponse: { name: call.name, response: out.isError ? { error: out.result } : { result: out.result } } });
      }
      // 카드만 띄우면 되는 요청은 여기서 끝낸다(AI 를 한 번 더 부르지 않는다).
      if (replies.every((r) => r)) {
        if (!stepText) yield { type: 'text', text: (wroteText ? '\n\n' : '') + [...new Set(replies)].join(' ') };
        yield { type: 'done', stopReason: 'end', model, usage };
        return;
      }
      contents.push({ role: 'user', parts: responses });
    }

    yield { type: 'done', stopReason: 'end', model, usage };
  }
}

/** SSE 본문에서 data: JSON 줄을 하나씩 꺼낸다. */
async function* sseJson(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncIterable<GeminiChunk> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.search(/\r?\n\r?\n/)) >= 0) {
        const block = buf.slice(0, idx);
        buf = buf.slice(idx).replace(/^\r?\n\r?\n/, '');
        const data = block
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trimStart())
          .join('\n');
        if (data) yield JSON.parse(data) as GeminiChunk;
      }
    }
    const rest = buf.trim();
    if (rest.startsWith('data:')) yield JSON.parse(rest.slice(5).trimStart()) as GeminiChunk;
  } finally {
    reader.releaseLock();
  }
}

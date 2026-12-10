import crypto from 'node:crypto';
import { FEATURE_REGISTRY, FEATURE_NAMES } from './feature-engine.js';
import { validateCompiledRule, collectReferencedFacts, EVENT_FIELDS, BUILTIN_FACTS } from './ast.js';

const PROMPT_VERSION = 'night-watch-rule-compiler-v3';
const SCHEMA_VERSION = 'night-watch-ast-v1';
const MAX_CONCURRENT_COMPILES = 6;
const DEFAULT_TIMEOUT_MS = 4500;
const DEFAULT_RETRY_BUDGET_MS = 1500;
const cache = new Map();

function compareCodePoints(left, right) {
  const a = [...left].map((character) => character.codePointAt(0));
  const b = [...right].map((character) => character.codePointAt(0));
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  return a.length - b.length;
}

function schemaForRule() {
  const condition = {
    oneOf: [
      {
        type: 'object', additionalProperties: false, required: ['fact', 'op', 'value'],
        properties: { fact: { type: 'string', minLength: 1 }, op: { enum: ['eq','neq','gt','gte','lt','lte','in','not_in','contains_any','is_missing'] }, value: {} },
      },
      { type: 'object', additionalProperties: false, required: ['all'], properties: { all: { type: 'array', items: { $ref: '#/$defs/condition' } } } },
      { type: 'object', additionalProperties: false, required: ['any'], properties: { any: { type: 'array', items: { $ref: '#/$defs/condition' } } } },
      { type: 'object', additionalProperties: false, required: ['not'], properties: { not: { $ref: '#/$defs/condition' } } },
    ],
  };
  return {
    type: 'object', additionalProperties: false, required: ['when', 'then', 'stop'],
    properties: {
      when: { $ref: '#/$defs/condition' },
      then: {
        type: 'object', additionalProperties: false, required: ['decision','reason','freeze'],
        properties: {
          decision: { enum: ['APPROVE','HOLD','DECLINE'] },
          reason: { enum: ['ACCOUNT_TAKEOVER','MULE_ACTIVITY','SOCIAL_ENGINEERING_SCAM','CARD_TESTING','DORMANT_REACTIVATION','NONE'] },
          freeze: { type: 'boolean' },
        },
      },
      stop: { type: 'boolean' },
    },
    $defs: { condition },
  };
}

function buildSystemPrompt() {
  const featureLines = FEATURE_REGISTRY.map((item) => ({
    name: item.name, aggregation: item.agg, event_types: item.event_types, key: item.key,
    target: item.target, filter: item.filter, window_mins: item.window_mins,
    include_current: item.include_current, empty_value: item.empty_value,
  }));
  return [
    'You compile Night Watch bank fraud rules into the supplied JSON AST. You do not decide transactions.',
    'Follow Night Watch Rule Language sections 1.1–1.8 exactly. The desk wording follows the published conventions.',
    'Return only the required structured JSON object with when, then, and stop. Do not include rule id or priority.',
    'Condition groups: all = every child, any = at least one child, not = logical negation. Preserve nesting.',
    'Operators: eq, neq, gt, gte, lt, lte, in, not_in, contains_any, is_missing.',
    'Missing/null facts make every operator false except is_missing. Do not translate neq or not_in into a negated comparison.',
    'Use exact strict JSON value types. Booleans are not numbers. Numeric comparisons require integers.',
    'Boundary phrases: X or more / at least X => gte; X or less / no more than X => lte; more than X => gt; less than X => lt.',
    'Do not interpret vague words such as over, under, up to, within, between, around, about, above or below as numeric boundaries.',
    'Lists: is one of => in; is none of => not_in; contains any of these, ignoring case => contains_any.',
    'Published enums may be spoken naturally: elderly customers => ELDERLY; aged 60 or more => 60+; sent by RTGS => RTGS; point of sale => POS; online => ONLINE; fraud/legit => FRAUD/LEGIT.',
    'Open-text values (memo, names, places, merchant/biller categories, reset methods) must preserve exact quoted text and case.',
    'Numbers explicitly described as the number 1 are numeric 1; the string "7000" is a string.',
    'Empty all groups are true; empty any groups are false. An empty value list for in is false; for not_in it is true.',
    'The outcome must be complete: decision APPROVE/HOLD/DECLINE, reason from the allowed enum, freeze boolean, stop boolean.',
    'Freeze is true only when the text says freeze the account and decision is DECLINE. Stop true only when the text says do not check further; keep checking the rest means false.',
    'Unknown concepts or unsupported feature windows in otherwise valid rule text must become fact "unknown.<slug>". Never invent a feature name or substitute a nearby window.',
    'Do not add conditions that are not explicitly stated. Do not infer intent from memo, customer name, event data or fraud purpose.',
    `Official event fields: ${[...EVENT_FIELDS].join(', ')}`,
    `Official built-in facts: ${[...BUILTIN_FACTS].join(', ')}`,
    `Official feature registry (all 49): ${JSON.stringify(featureLines)}`,
  ].join('\n');
}

function extractJsonContent(payload) {
  const content = payload?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return JSON.parse(content);
  if (Array.isArray(content)) {
    const textPart = content.find((part) => part?.type === 'text' && typeof part.text === 'string');
    if (textPart) return JSON.parse(textPart.text);
  }
  throw new Error('Compiler provider returned no structured JSON content');
}

function createCompatibleProvider({ name, apiKey, model, baseUrl, siteUrl, appName }) {
  if (!apiKey) return null;
  return {
    name,
    model,
    async compile(ruleText, { signal, correction } = {}) {
      const headers = {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      };
      if (name === 'openrouter') {
        if (siteUrl) headers['HTTP-Referer'] = siteUrl;
        if (appName) headers['X-Title'] = appName;
      }
      const response = await fetch(baseUrl, {
        method: 'POST',
        headers,
        signal,
        body: JSON.stringify({
          model,
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: buildSystemPrompt() },
            {
              role: 'user',
              content: `Compile this exact rule text into the required JSON object with when, then, and stop. Preserve every stated condition and outcome. Do not include rule metadata.\n${correction ? `Correction required: ${correction}\n` : ''}\n${ruleText}`,
            },
          ],
        }),
      });
      if (!response.ok) {
        const detail = (await response.text()).slice(0, 1000);
        throw new Error(`${name} compiler returned HTTP ${response.status}: ${detail}`);
      }
      return extractJsonContent(await response.json());
    },
  };
}

function createProviderChain({
  groqApiKey = process.env.GROQ_API_KEY,
  groqModel = process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
  groqBaseUrl = process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1/chat/completions',
  openRouterApiKey = process.env.OPENROUTER_API_KEY,
  openRouterModel = process.env.OPENROUTER_MODEL || 'openai/gpt-oss-120b',
  openRouterBaseUrl = process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1/chat/completions',
  openRouterSiteUrl = process.env.OPENROUTER_SITE_URL,
  openRouterAppName = process.env.OPENROUTER_APP_NAME || 'Night Watch',
} = {}) {
  const providers = [
    createCompatibleProvider({ name: 'groq', apiKey: groqApiKey, model: groqModel, baseUrl: groqBaseUrl }),
    createCompatibleProvider({ name: 'openrouter', apiKey: openRouterApiKey, model: openRouterModel, baseUrl: openRouterBaseUrl, siteUrl: openRouterSiteUrl, appName: openRouterAppName }),
  ].filter(Boolean);

  const version = providers.map((provider) => `${provider.name}:${provider.model}`).join('|') || 'local-fallback-v1';

  async function compile(ruleText, options = {}) {
    if (providers.length === 0) throw new Error('No Groq or OpenRouter API key configured');
    const failures = [];
    const eligibleProviders = providers.filter((provider) => !options.excludeProviders?.includes(provider.name));
    for (let index = 0; index < eligibleProviders.length; index += 1) {
      const provider = eligibleProviders[index];
      options.onProviderAttempt?.(provider.name);
      const remainingMs = options.deadlineAt
        ? Math.max(1, options.deadlineAt - Date.now())
        : 2500;
      const providersLeft = eligibleProviders.length - index;
      const providerBudgetMs = Math.max(350, Math.floor(remainingMs / providersLeft));
      const providerController = new AbortController();
      const abortFromParent = () => providerController.abort(options.signal?.reason);
      if (options.signal?.aborted) abortFromParent();
      else options.signal?.addEventListener('abort', abortFromParent, { once: true });
      const providerTimer = setTimeout(
        () => providerController.abort(new Error(`${provider.name} compiler attempt timed out`)),
        providerBudgetMs,
      );
      try {
        const ast = await provider.compile(ruleText, { ...options, signal: providerController.signal });
        options.onProviderSuccess?.(provider.name);
        return { ast, provider: provider.name, model: provider.model };
      } catch (error) {
        failures.push(`${provider.name}: ${error?.message || 'unknown provider error'}`);
        options.onProviderFailure?.(provider.name, error);
        if (options.signal?.aborted) break;
      } finally {
        clearTimeout(providerTimer);
        options.signal?.removeEventListener('abort', abortFromParent);
      }
    }
    throw new Error(`All rule compiler providers failed. ${failures.join(' | ')}`);
  }

  return { compile, version, providers: providers.map(({ name, model }) => ({ name, model })) };
}

function cacheKey(text, modelVersion) {
  return crypto.createHash('sha256')
    .update(`${modelVersion}:${PROMPT_VERSION}:${SCHEMA_VERSION}:${text}`, 'utf8')
    .digest('hex');
}

function conditionLeaf(fact, op, value) {
  return { fact, op, value };
}

/** Small deterministic fallback for the two published Night 0 rule phrasings. */
export function compilePublishedFallback(ruleText) {
  const text = ruleText.toLowerCase();
  const atoms = [];
  const patterns = [
    {
      regex: /(?:the customer's|customer's|their)\s+(?:latest\s+)?sim(?:\s+swap)?\s+(?:(?:was\s+)?swapped\s+|was\s+)?(\d+)\s+minutes?\s+ago\s+or\s+less/g,
      make: (match) => conditionLeaf('f.mins_since_sim_swap', 'lte', Number(match[1])),
    },
    {
      regex: /(?:it's\s+a\s+)?transfer\s+to\s+a\s+payee\s+(?:(?:this\s+customer\s+has|they\s+have)\s+)?never\s+paid\s+before/g,
      make: () => conditionLeaf('counterparty.is_new', 'eq', true),
    },
    {
      regex: /(?:the\s+)?(?:customer\s+has\s+)?failed\s+to\s+log\s+in\s+(\d+)\s+or\s+more\s+times\s+in\s+the\s+(\d+)\s+minutes?\s+before\s+this\s+(?:event|one)/g,
      make: (match) => conditionLeaf(`f.failed_logins_${Number(match[2])}m`, 'gte', Number(match[1])),
    },
    {
      regex: /(?:the\s+)?(?:transaction\s+)?amount\s+(?:is\s+)?(?:at\s+least\s+)?(\d+)\s+taka(?:\s+or\s+more)?/g,
      make: (match) => conditionLeaf('event.amount', 'gte', Number(match[1])),
    },
    {
      regex: /(?:the\s+account|this\s+account)\s+(?:has\s+already\s+sent|already\s+made|has\s+made)\s+(?:(?:at\s+least\s+(\d+))|(\d+)\s+or\s+more)\s+outgoing\s+payments?\s*\([^)]*\)\s+in\s+the\s+(\d+)\s+minutes?\s+before\s+this\s+one/g,
      make: (match) => conditionLeaf(`f.out_count_${Number(match[3])}m`, 'gte', Number(match[1] || match[2])),
    },
  ];
  for (const { regex, make } of patterns) {
    for (const match of text.matchAll(regex)) {
      atoms.push({ index: match.index, end: match.index + match[0].length, node: make(match) });
    }
  }
  atoms.sort((a, b) => a.index - b.index);
  if (atoms.length === 0) throw new Error('Local fallback parser does not recognize this rule wording; configure an LLM compiler key');

  const eitherStart = text.indexOf('either ');
  let condition;
  if (eitherStart >= 0) {
    const groupAtoms = atoms.filter((atom) => atom.index >= eitherStart);
    if (groupAtoms.length < 2) throw new Error('Could not resolve both sides of either/or group');
    const left = groupAtoms[groupAtoms.length - 2];
    const right = groupAtoms[groupAtoms.length - 1];
    const anyNode = { any: [left.node, right.node] };
    const rest = atoms.filter((atom) => atom !== left && atom !== right).map((atom) => atom.node);
    condition = { all: [...rest, anyNode] };
  } else if (atoms.length === 1) {
    condition = atoms[0].node;
  } else {
    condition = { all: atoms.map((atom) => atom.node) };
  }

  let decision = null;
  if (/\bdecline it\b/.test(text)) decision = 'DECLINE';
  else if (/\bhold it\b/.test(text)) decision = 'HOLD';
  else if (/\bapprove it\b/.test(text)) decision = 'APPROVE';
  if (!decision) throw new Error('Local fallback parser could not identify the decision');

  let reason = 'NONE';
  const reasonPatterns = [
    ['ACCOUNT_TAKEOVER', /account takeover/],
    ['MULE_ACTIVITY', /mule activity/],
    ['SOCIAL_ENGINEERING_SCAM', /social engineering scam/],
    ['CARD_TESTING', /card testing/],
    ['DORMANT_REACTIVATION', /dormant reactivation/],
  ];
  for (const [code, regex] of reasonPatterns) if (regex.test(text)) { reason = code; break; }

  return {
    when: condition,
    then: { decision, reason, freeze: decision === 'DECLINE' && /freeze the account/.test(text) },
    stop: /don't check any further rules|do not check any further rules|once that matches,? don't check any further rules/.test(text),
  };
}

export function createRuleCompiler({
  groqApiKey = process.env.GROQ_API_KEY,
  groqModel = process.env.GROQ_MODEL || 'openai/gpt-oss-120b',
  groqBaseUrl = process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1/chat/completions',
  openRouterApiKey = process.env.OPENROUTER_API_KEY,
  openRouterModel = process.env.OPENROUTER_MODEL || 'openai/gpt-oss-120b',
  openRouterBaseUrl = process.env.OPENROUTER_BASE_URL || 'https://openrouter.ai/api/v1/chat/completions',
  openRouterSiteUrl = process.env.OPENROUTER_SITE_URL,
  openRouterAppName = process.env.OPENROUTER_APP_NAME || 'Night Watch',
  llmCompile,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxConcurrent = MAX_CONCURRENT_COMPILES,
  allowLocalFallback = true,
} = {}) {
  const providerChain = llmCompile ? null : createProviderChain({
    groqApiKey, groqModel, groqBaseUrl, openRouterApiKey, openRouterModel,
    openRouterBaseUrl, openRouterSiteUrl, openRouterAppName,
  });
  const compileWithLLM = llmCompile || (providerChain?.providers.length ? providerChain.compile : null);
  const modelVersion = llmCompile ? 'custom-llm-compiler-v1' : (providerChain?.version || 'local-fallback-v1');

  async function compileOne(rule, deadlineAt, metrics) {
    const key = cacheKey(rule.text, modelVersion);
    const cached = cache.get(key);
    if (cached) {
      metrics.cacheHits += 1;
      return structuredClone(cached);
    }

    let raw;
    if (compileWithLLM) {
      const remaining = Math.max(1, deadlineAt - Date.now());
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error('Rule compilation deadline exceeded')), remaining);
      try {
        let providerUsed = null;
        const firstResult = await compileWithLLM(rule.text, {
          signal: controller.signal,
          model: groqModel,
          deadlineAt,
          onProviderAttempt: (provider) => { metrics.llmCalls += 1; metrics.providerAttempts.push(provider); },
          onProviderSuccess: (provider) => metrics.providerSuccesses.push(provider),
        });
        providerUsed = firstResult?.provider || null;
        raw = firstResult?.ast || firstResult;
        try {
          const validated = validateCompiledRule({ id: rule.id, ...raw }, { featureNames: FEATURE_NAMES });
          const semantic = { when: validated.when, then: validated.then, stop: validated.stop };
          cache.set(key, structuredClone(semantic));
          return semantic;
        } catch (firstError) {
          if (deadlineAt - Date.now() <= DEFAULT_RETRY_BUDGET_MS) throw firstError;
          const retryResult = await compileWithLLM(rule.text, {
            signal: controller.signal,
            model: groqModel,
            deadlineAt,
            excludeProviders: providerUsed === 'groq' && providerChain?.providers.length > 1 ? ['groq'] : [],
            onProviderAttempt: (provider) => { metrics.llmCalls += 1; metrics.providerAttempts.push(provider); },
            onProviderSuccess: (provider) => metrics.providerSuccesses.push(provider),
            correction: `Your previous AST was invalid: ${firstError.message}. Return a corrected AST using only official facts and operators.`,
          });
          raw = retryResult?.ast || retryResult;
          const validated = validateCompiledRule({ id: rule.id, ...raw }, { featureNames: FEATURE_NAMES });
          const semantic = { when: validated.when, then: validated.then, stop: validated.stop };
          cache.set(key, structuredClone(semantic));
          return semantic;
        }
      } finally {
        clearTimeout(timer);
      }
    }

    if (!allowLocalFallback) throw new Error('No LLM compiler configured');
    raw = compilePublishedFallback(rule.text);
    const validated = validateCompiledRule({ id: rule.id, ...raw }, { featureNames: FEATURE_NAMES });
    const semantic = { when: validated.when, then: validated.then, stop: validated.stop };
    cache.set(key, structuredClone(semantic));
    return semantic;
  }

  async function compileRuleset(rawRuleset, options = {}) {
    const startedAt = Date.now();
    const limitMs = options.timeoutMs ?? timeoutMs;
    const deadlineAt = startedAt + limitMs;
    const metrics = { cacheHits: 0, llmCalls: 0, providerAttempts: [], providerSuccesses: [], durationMs: 0 };

    try {
      if (!rawRuleset || typeof rawRuleset !== 'object' || !Array.isArray(rawRuleset.rules) || !rawRuleset.default) {
        throw new TypeError('Malformed ruleset structure');
      }
      if (!['APPROVE', 'HOLD', 'DECLINE'].includes(rawRuleset.default.decision) || !['ACCOUNT_TAKEOVER','MULE_ACTIVITY','SOCIAL_ENGINEERING_SCAM','CARD_TESTING','DORMANT_REACTIVATION','NONE'].includes(rawRuleset.default.reason)) {
        throw new TypeError('Ruleset default decision/reason is invalid');
      }
      const enabled = rawRuleset.rules.filter((rule) => rule.enabled === true);
      const compiled = [];
      for (let offset = 0; offset < enabled.length; offset += maxConcurrent) {
        const batch = enabled.slice(offset, offset + maxConcurrent);
        const results = await Promise.all(batch.map(async (rule) => {
          if (typeof rule.id !== 'string' || !Number.isInteger(rule.priority) || typeof rule.text !== 'string') {
            throw new TypeError('Enabled rule requires id, integer priority and text');
          }
          const semantic = await compileOne(rule, deadlineAt, metrics);
          const validated = validateCompiledRule({ id: rule.id, ...semantic }, { featureNames: FEATURE_NAMES });
          return { ...validated, priority: rule.priority };
        }));
        compiled.push(...results);
      }

      compiled.sort((a, b) => a.priority - b.priority || compareCodePoints(a.id, b.id));
      const allFacts = new Set();
      for (const rule of compiled) collectReferencedFacts(rule.when, allFacts);
      const requiredOutputFacts = [...allFacts]
        .filter((fact) => BUILTIN_FACTS.has(fact) || FEATURE_NAMES.has(fact))
        .sort(compareCodePoints);

      metrics.durationMs = Date.now() - startedAt;
      if (metrics.durationMs > limitMs) throw new Error('Rule compilation deadline exceeded');

      return {
        ok: true,
        compiledRuleset: {
          version: rawRuleset.version,
          default_decision: rawRuleset.default.decision,
          default_reason: rawRuleset.default.reason,
          enabled_rules: compiled,
          required_facts: [...allFacts].sort(compareCodePoints),
          required_output_facts: requiredOutputFacts,
          compiler_version: PROMPT_VERSION,
          schema_version: SCHEMA_VERSION,
          model_version: modelVersion,
          providers: providerChain?.providers || [],
        },
        metrics,
      };
    } catch (error) {
      metrics.durationMs = Date.now() - startedAt;
      return {
        ok: false,
        error: 'COMPILATION_FAILED',
        diagnostic: error?.message || 'Rule compilation failed',
        metrics,
      };
    }
  }

  return Object.freeze({ compileRuleset, cacheSize: () => cache.size, clearCache: () => cache.clear() });
}

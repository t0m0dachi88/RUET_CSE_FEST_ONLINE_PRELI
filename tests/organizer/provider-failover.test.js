import test from 'node:test';
import assert from 'node:assert/strict';
import { createRuleCompiler } from '../../src/modules/rules/rule-compiler.js';

const ruleset = {
  version: 'PROVIDER-TEST',
  default: { decision: 'APPROVE', reason: 'NONE' },
  rules: [{
    id: 'R-TEST', priority: 1, enabled: true,
    text: 'If the transaction amount is at least 50000 Taka, decline it as an account takeover, freeze the account, and do not check any further rules.',
  }],
};

const validAst = {
  when: { fact: 'event.amount', op: 'gte', value: 50000 },
  then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true },
  stop: true,
};

function jsonResponse(ast) {
  return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(ast) } }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

test('Groq is primary and OpenRouter is used when Groq fails', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), headers: options.headers });
    if (String(url).includes('groq.com')) return new Response('rate limited', { status: 429 });
    return jsonResponse(validAst);
  };
  try {
    const compiler = createRuleCompiler({
      groqApiKey: 'test-groq-key',
      openRouterApiKey: 'test-openrouter-key',
      allowLocalFallback: false,
      timeoutMs: 4000,
    });
    compiler.clearCache();
    const result = await compiler.compileRuleset(ruleset);
    assert.equal(result.ok, true);
    assert.deepEqual(calls.map((call) => call.url), [
      'https://api.groq.com/openai/v1/chat/completions',
      'https://openrouter.ai/api/v1/chat/completions',
    ]);
    assert.equal(calls[0].headers.authorization, 'Bearer test-groq-key');
    assert.equal(calls[1].headers.authorization, 'Bearer test-openrouter-key');
    assert.deepEqual(result.compiledRuleset.enabled_rules[0].when, validAst.when);
    assert.deepEqual(result.metrics.providerAttempts, ['groq', 'openrouter']);
    assert.deepEqual(result.metrics.providerSuccesses, ['openrouter']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Groq success does not call OpenRouter', async () => {
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return jsonResponse(validAst);
  };
  try {
    const compiler = createRuleCompiler({
      groqApiKey: 'test-groq-key',
      openRouterApiKey: 'test-openrouter-key',
      allowLocalFallback: false,
    });
    compiler.clearCache();
    const result = await compiler.compileRuleset({ ...ruleset, version: 'GROQ-ONLY' });
    assert.equal(result.ok, true);
    assert.equal(calls.length, 1);
    assert.match(calls[0], /groq\.com/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('provider configuration reports no secrets in compiled metadata', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => jsonResponse(validAst);
  try {
    const compiler = createRuleCompiler({
      groqApiKey: 'secret-groq',
      openRouterApiKey: 'secret-router',
      allowLocalFallback: false,
    });
    compiler.clearCache();
    const result = await compiler.compileRuleset({ ...ruleset, version: 'NO-SECRETS' });
    assert.equal(result.ok, true);
    const metadata = JSON.stringify(result.compiledRuleset);
    assert.equal(metadata.includes('secret-groq'), false);
    assert.equal(metadata.includes('secret-router'), false);
    assert.deepEqual(result.compiledRuleset.providers, [
      { name: 'groq', model: 'openai/gpt-oss-120b' },
      { name: 'openrouter', model: 'openai/gpt-oss-120b' },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

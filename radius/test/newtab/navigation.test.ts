import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildNavigationUrl,
  isDirectNavigationInput,
} from '../../src/renderer/internal-pages/newtab/helpers/navigation.ts'

test('isDirectNavigationInput accepts inputs with explicit URL schemes', () => {
  assert.equal(isDirectNavigationInput('https://example.com'), true)
  assert.equal(isDirectNavigationInput('http://example.com'), true)
  assert.equal(isDirectNavigationInput('mailto:foo@example.com'), true)
  assert.equal(isDirectNavigationInput('chrome://settings'), true)
  assert.equal(isDirectNavigationInput('radius://settings'), true)
  assert.equal(isDirectNavigationInput('file:///etc/hosts'), true)
})

test('isDirectNavigationInput accepts bare hostnames with a dotted TLD', () => {
  assert.equal(isDirectNavigationInput('example.com'), true)
  assert.equal(isDirectNavigationInput('foo.bar.io'), true)
  assert.equal(isDirectNavigationInput('localhost.dev'), true)
  assert.equal(isDirectNavigationInput('example.com/path'), true)
  assert.equal(isDirectNavigationInput('example.com:8080'), true)
})

test('isDirectNavigationInput rejects whitespace and search-y inputs', () => {
  assert.equal(isDirectNavigationInput(''), false)
  assert.equal(isDirectNavigationInput('  '), false)
  assert.equal(isDirectNavigationInput('hello world'), false)
  assert.equal(isDirectNavigationInput('what is the weather'), false)
})

test('localhost is a direct navigation that opens over http', () => {
  assert.equal(isDirectNavigationInput('localhost'), true)
  assert.equal(buildNavigationUrl('localhost'), 'http://localhost')
})

test('isDirectNavigationInput rejects single-segment hostnames and very short TLDs', () => {
  assert.equal(isDirectNavigationInput('example'), false)
  assert.equal(isDirectNavigationInput('example.x'), false)
})

test('buildNavigationUrl passes through inputs that already have a scheme', () => {
  assert.equal(buildNavigationUrl('https://example.com'), 'https://example.com')
  assert.equal(buildNavigationUrl('chrome://settings'), 'chrome://settings')
  assert.equal(buildNavigationUrl('radius://settings'), 'radius://settings')
})

test('buildNavigationUrl prepends https:// to bare hostnames', () => {
  assert.equal(buildNavigationUrl('example.com'), 'https://example.com')
  assert.equal(buildNavigationUrl('foo.bar.io/path'), 'https://foo.bar.io/path')
})

test('buildNavigationUrl wraps non-URL input in a Google search', () => {
  assert.equal(
    buildNavigationUrl('hello world'),
    'https://www.google.com/search?q=hello%20world',
  )
  assert.equal(
    buildNavigationUrl('TypeScript & you'),
    'https://www.google.com/search?q=TypeScript%20%26%20you',
  )
})

test('buildNavigationUrl trims whitespace before classification', () => {
  assert.equal(buildNavigationUrl('  example.com  '), 'https://example.com')
})

test('buildNavigationUrl prefixes https to host:port input', () => {
  assert.equal(buildNavigationUrl('example.com:8080'), 'https://example.com:8080')
})

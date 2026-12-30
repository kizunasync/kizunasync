/**
 * A promise assertion that nobody awaits or returns settles after its test has
 * been judged, so it pins nothing. The rule covers `rejects`, `resolves`,
 * `expect.poll`, the Playwright web-first matchers and `fc.assert`.
 */

const ASSERTION_MESSAGE = 'await or return this assertion: it answers a promise, and an assertion nobody awaits cannot fail its test'

const PROPERTY_MESSAGE = 'await or return fc.assert(…): it answers a promise, and a property nobody awaits cannot fail its test'

/** The matchers Playwright retries until they pass, each of which answers a promise. */
const WEB_FIRST_MATCHERS = new Set([
  'toBeAttached',
  'toBeChecked',
  'toBeDisabled',
  'toBeEditable',
  'toBeEmpty',
  'toBeEnabled',
  'toBeFocused',
  'toBeHidden',
  'toBeInViewport',
  'toBeOK',
  'toBeVisible',
  'toContainClass',
  'toContainText',
  'toHaveAccessibleDescription',
  'toHaveAccessibleErrorMessage',
  'toHaveAccessibleName',
  'toHaveAttribute',
  'toHaveClass',
  'toHaveCount',
  'toHaveCSS',
  'toHaveId',
  'toHaveJSProperty',
  'toHaveRole',
  'toHaveScreenshot',
  'toHaveText',
  'toHaveTitle',
  'toHaveURL',
  'toHaveValue',
  'toHaveValues',
  'toMatchAriaSnapshot',
  'toPass',
])

/**
 * Whether the node is the `expect` identifier or one of its members, such as
 * `expect.poll` or `expect.soft`.
 *
 * @param {import('estree').Node} node
 * @returns {boolean}
 */
function isExpectCallee(node) {
  return node.type === 'MemberExpression' ? isExpectCallee(node.object) : node.type === 'Identifier' && node.name === 'expect'
}

/**
 * Whether the call closes an `expect(…)` chain that answers a promise.
 *
 * @param {import('estree').CallExpression} node
 * @returns {boolean}
 */
function isPromiseAssertion(node) {
  if (node.callee.type !== 'MemberExpression') {
    return false
  }

  const matcher = node.callee.property.name
  const modifiers = []
  let link = node.callee.object

  while (link.type === 'MemberExpression') {
    modifiers.push(link.property.name)
    link = link.object
  }

  if (link.type !== 'CallExpression' || !isExpectCallee(link.callee)) {
    return false
  }

  const isPolled = link.callee.type === 'MemberExpression' && link.callee.property.name === 'poll'

  return isPolled || WEB_FIRST_MATCHERS.has(matcher) || modifiers.includes('rejects') || modifiers.includes('resolves')
}

/**
 * @param {import('estree').CallExpression} node
 * @returns {boolean}
 */
function isPropertyAssertion(node) {
  return node.callee.type === 'MemberExpression' && node.callee.object.name === 'fc' && node.callee.property.name === 'assert'
}

/**
 * @param {import('estree').Node} node
 * @returns {boolean}
 */
function isPromiseAll(node) {
  return node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && node.callee.object.name === 'Promise' && node.callee.property.name === 'all'
}

/**
 * Whether the surrounding code takes the promise: it is awaited, returned, the
 * body of an arrow function, or an element of a `Promise.all` that is itself
 * taken.
 *
 * @param {import('estree').Node} node
 * @returns {boolean}
 */
function isConsumed(node) {
  const { parent } = node

  if (parent.type === 'AwaitExpression' || parent.type === 'ReturnStatement') {
    return true
  }

  if (parent.type === 'ArrowFunctionExpression') {
    return parent.body === node
  }

  return parent.type === 'ArrayExpression' && isPromiseAll(parent.parent) && isConsumed(parent.parent)
}

/** @type {import('eslint').Rule.RuleModule} */
const rule = {
  meta: {
    type: 'problem',
    docs: { description: 'Require every assertion that answers a promise to be awaited or returned' },
    schema: [],
    messages: { assertion: ASSERTION_MESSAGE, property: PROPERTY_MESSAGE },
  },
  create(context) {
    return {
      CallExpression(node) {
        const isProperty = isPropertyAssertion(node)

        if ((isProperty || isPromiseAssertion(node)) && !isConsumed(node)) {
          context.report({ node, messageId: isProperty ? 'property' : 'assertion' })
        }
      },
    }
  },
}

export default rule

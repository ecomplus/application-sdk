'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const Module = require('node:module')
const path = require('node:path')

const setupStoresPath = path.resolve(__dirname, '..', 'lib', 'services', 'setup-stores.js')

const createHarness = ({ authDoc, storeHandler }) => {
  const calls = []
  const updates = []
  const deletes = []
  const scheduled = []
  let removed = false

  const origLoad = Module._load
  const origSetTimeout = global.setTimeout

  Module._load = function (request, parent, isMain) {
    if (request === '@ecomplus/client') {
      return {
        store: options => {
          calls.push(options)
          return storeHandler(options, calls.length)
        }
      }
    }
    return origLoad.apply(this, arguments)
  }

  global.setTimeout = (fn, ms, ...args) => {
    // Run api-request scheduling immediately; capture setup-stores polling timers
    if (ms === 200 || ms === 500 || ms === 1000) {
      scheduled.push(ms)
      return { unref () {} }
    }
    fn(...args)
    return { unref () {} }
  }

  const clearSdkCache = () => {
    for (const key of Object.keys(require.cache)) {
      if (key.includes(`${path.sep}lib${path.sep}`)) {
        delete require.cache[key]
      }
    }
  }

  const doc = { ...authDoc }
  const collRef = {
    where (field, op, value) {
      return {
        orderBy () {
          return {
            limit () {
              return {
                async get () {
                  const match = !removed && doc[field] === value
                  return {
                    empty: !match,
                    docs: match ? [{ data: () => ({ ...doc }) }] : []
                  }
                }
              }
            }
          }
        },
        async get () {
          if (removed) {
            return { size: 0, forEach () {} }
          }
          return {
            size: 1,
            forEach (cb) {
              cb({ data: () => ({ ...doc }) })
            }
          }
        }
      }
    },
    doc (id) {
      return {
        async update (data) {
          if (removed) {
            throw new Error(`Document ${id} not found`)
          }
          updates.push({ id, data })
          Object.assign(doc, data)
        },
        async delete () {
          deletes.push(id)
          removed = true
        }
      }
    }
  }

  const flush = () => new Promise(resolve => origSetTimeout(resolve, 40))

  const run = async (procedures = [{ triggers: [] }]) => {
    clearSdkCache()
    const setupStores = require(setupStoresPath)
    let callbackArgs
    setupStores({
      collRef,
      debug: null,
      axios: { post: () => Promise.resolve({ data: {} }) }
    }, {
      procedures,
      callback: async (error, info) => {
        callbackArgs = { error, info }
      }
    })
    await flush()
    return { doc, calls, updates, deletes, scheduled, callbackArgs }
  }

  const restore = () => {
    Module._load = origLoad
    global.setTimeout = origSetTimeout
    clearSdkCache()
  }

  return { run, restore }
}

const baseAuthDoc = {
  store_id: 1001,
  application_id: 'app-123',
  authentication_id: 'auth-456',
  access_token: 'tok-789',
  setted_up: false,
  created_at: new Date('2026-01-01T00:00:00Z'),
  updated_at: new Date('2026-01-01T00:00:00Z')
}

test('401 scope error removes store from queue and updates app hidden_data', async () => {
  const harness = createHarness({
    authDoc: baseAuthDoc,
    storeHandler: options => {
      if (options.url === '/procedures.json') {
        const err = new Error('Unauthorized')
        err.response = {
          status: 401,
          config: { url: '/procedures.json', method: 'post' },
          data: { error_code: 101, message: 'Missing scope' }
        }
        return Promise.reject(err)
      }
      if (options.url === '/applications/app-123/hidden_data.json' && options.method === 'PATCH') {
        return Promise.resolve({ status: 204, data: {} })
      }
      return Promise.reject(new Error(`Unexpected call: ${options.method} ${options.url}`))
    }
  })

  try {
    const res = await harness.run()
    assert.equal(res.doc.setted_up, true)
    assert.equal(res.updates.length, 1)
    assert.deepEqual(res.updates[0], { id: 'auth-456', data: { setted_up: true } })
    assert.ok(res.callbackArgs && res.callbackArgs.error)
    assert.equal(res.callbackArgs.info.storeId, 1001)

    const hiddenPatches = res.calls.filter(c =>
      c.url === '/applications/app-123/hidden_data.json' && c.method === 'PATCH'
    )
    assert.ok(hiddenPatches.some(c => c.data && c.data.setup_error))
    const setupPatch = hiddenPatches.find(c => c.data && c.data.setup_error)
    assert.equal(setupPatch.data.setup_error.url, '/procedures.json')
    assert.equal(setupPatch.data.setup_error.response.error_code, 101)
  } finally {
    harness.restore()
  }
})

test('403 forbidden error removes store from queue and saves setup_error and last_api_error', async () => {
  const harness = createHarness({
    authDoc: baseAuthDoc,
    storeHandler: options => {
      if (options.url === '/procedures.json') {
        const err = new Error('Forbidden')
        err.response = {
          status: 403,
          config: { url: '/procedures.json', method: 'post' },
          data: { error_code: 403, message: 'Forbidden scope' }
        }
        return Promise.reject(err)
      }
      if (options.url === '/applications/app-123/hidden_data.json' && options.method === 'PATCH') {
        return Promise.resolve({ status: 204, data: {} })
      }
      return Promise.reject(new Error(`Unexpected call: ${options.method} ${options.url}`))
    }
  })

  try {
    const res = await harness.run()
    assert.equal(res.doc.setted_up, true)
    assert.equal(res.updates.length, 1)
    const setupPatch = res.calls.find(c =>
      c.url === '/applications/app-123/hidden_data.json' && c.method === 'PATCH'
    )
    assert.ok(setupPatch)
    assert.equal(setupPatch.data.setup_error.response.error_code, 403)
    assert.deepEqual(setupPatch.data.last_api_error, setupPatch.data.setup_error)
  } finally {
    harness.restore()
  }
})

test('401 error_code 102 deletes auth without calling update or hidden_data', async () => {
  const harness = createHarness({
    authDoc: baseAuthDoc,
    storeHandler: options => {
      if (options.url === '/procedures.json') {
        const err = new Error('Auth failed')
        err.response = {
          status: 401,
          config: { url: '/procedures.json', method: 'post' },
          data: { error_code: 102, message: 'Authentication failed for this user ID' }
        }
        return Promise.reject(err)
      }
      return Promise.reject(new Error(`Unexpected call: ${options.method} ${options.url}`))
    }
  })

  try {
    const res = await harness.run()
    assert.deepEqual(res.deletes, ['auth-456'])
    assert.equal(res.updates.length, 0)
    assert.equal(res.calls.length, 1)
  } finally {
    harness.restore()
  }
})

test('401 when hidden_data PATCH fails does not retry hidden_data PATCH again', async () => {
  const harness = createHarness({
    authDoc: baseAuthDoc,
    storeHandler: options => {
      if (options.url === '/procedures.json') {
        const err = new Error('Unauthorized')
        err.response = {
          status: 401,
          config: { url: '/procedures.json', method: 'post' },
          data: { error_code: 101, message: 'Missing scope' }
        }
        return Promise.reject(err)
      }
      if (options.url === '/applications/app-123/hidden_data.json' && options.method === 'PATCH') {
        const err = new Error('Forbidden')
        err.response = { status: 403, data: { message: 'Cannot write hidden_data' } }
        return Promise.reject(err)
      }
      return Promise.reject(new Error(`Unexpected call: ${options.method} ${options.url}`))
    }
  })

  try {
    const res = await harness.run()
    assert.equal(res.doc.setted_up, true)
    assert.equal(res.updates.length, 1)
    const hiddenPatches = res.calls.filter(c => c.url === '/applications/app-123/hidden_data.json')
    assert.equal(hiddenPatches.length, 1)
  } finally {
    harness.restore()
  }
})

test('401 error_code 132 (expired token) does not prematurely remove store from queue', async () => {
  const prevDisableRetry = process.env.ECOM_AUTH_DISABLE_API_RETRY
  process.env.ECOM_AUTH_DISABLE_API_RETRY = '1'
  const harness = createHarness({
    authDoc: baseAuthDoc,
    storeHandler: options => {
      if (options.url === '/procedures.json') {
        const err = new Error('Token expired')
        err.response = {
          status: 401,
          config: { url: '/procedures.json', method: 'post' },
          data: { error_code: 132, message: 'Token was valid, but expired' }
        }
        return Promise.reject(err)
      }
      return Promise.reject(new Error(`Unexpected call: ${options.method} ${options.url}`))
    }
  })

  try {
    const res = await harness.run()
    assert.equal(res.doc.setted_up, false)
    assert.equal(res.updates.length, 0)
  } finally {
    if (prevDisableRetry === undefined) {
      delete process.env.ECOM_AUTH_DISABLE_API_RETRY
    } else {
      process.env.ECOM_AUTH_DISABLE_API_RETRY = prevDisableRetry
    }
    harness.restore()
  }
})

test('400 non-auth error leaves store in queue', async () => {
  const harness = createHarness({
    authDoc: baseAuthDoc,
    storeHandler: options => {
      if (options.url === '/procedures.json') {
        const err = new Error('Bad Request')
        err.response = {
          status: 400,
          config: { url: '/procedures.json', method: 'post' },
          data: { error_code: 400, message: 'Invalid procedure' }
        }
        return Promise.reject(err)
      }
      return Promise.reject(new Error(`Unexpected call: ${options.method} ${options.url}`))
    }
  })

  try {
    const res = await harness.run()
    assert.equal(res.doc.setted_up, false)
    assert.equal(res.updates.length, 0)
  } finally {
    harness.restore()
  }
})

test('successful setup marks store as setted_up without touching hidden_data', async () => {
  const harness = createHarness({
    authDoc: baseAuthDoc,
    storeHandler: options => {
      if (options.url === '/procedures.json') {
        return Promise.resolve({ status: 201, data: { _id: 'proc-1' } })
      }
      return Promise.reject(new Error(`Unexpected call: ${options.method} ${options.url}`))
    }
  })

  try {
    const res = await harness.run()
    assert.equal(res.doc.setted_up, true)
    assert.equal(res.updates.length, 1)
    assert.equal(res.calls.length, 1)
    assert.equal(res.callbackArgs.error, undefined)
  } finally {
    harness.restore()
  }
})

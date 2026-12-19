import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { ConnectionAuthentication, HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import { rejectUnauthenticatedRequest } from '../../packages/shared/request-trust'
import { getHostService } from '../../packages/shared/host-contracts'
import { apply as applyChannels } from '../../packages/dsh-px-channels/src/index'

test('plugin routes require native host authentication before accepting loopback requests', () => {
  for (const status of [401, 403, 503]) {
    let actual = 0
    assert.equal(
      rejectUnauthenticatedRequest(
        { headers: { host: '127.0.0.1' } },
        {
          writeHead: (code) => {
            actual = code
          },
          end: () => {}
        },
        status === 503 ? undefined : { admit: () => ({ rejection: status as 401 | 403 }) }
      ),
      true
    )
    assert.equal(actual, status)
  }
  assert.equal(
    rejectUnauthenticatedRequest(
      { headers: { host: '127.0.0.1' } },
      {
        writeHead: () => {
          throw new Error('unexpected rejection')
        },
        end: () => {}
      },
      { admit: () => ({ peer: {} }) }
    ),
    false
  )
  // Legacy requestRejection mock remains supported alongside 0.3 admit().
  assert.equal(
    rejectUnauthenticatedRequest(
      { headers: { host: '127.0.0.1' } },
      {
        writeHead: () => {
          throw new Error('unexpected rejection')
        },
        end: () => {}
      },
      { requestRejection: () => undefined }
    ),
    false
  )
})

test('Cordis 4.2 traceable connection proxy unwraps cleanly without injecting connection.authentication', async () => {
  const app = new Context()
  const auth = new ConnectionAuthentication(app)
  let connectionService: HostConnectionService | undefined
  app.inject(['connection.authentication'], (connCtx: any) => {
    connectionService = new HostConnectionService(connCtx, [])
    auth.register({
      authenticate(request: any) {
        return request.headers?.cookie === 'dsh_session=valid' ? connectionService!.browserPeer : undefined
      }
    })
  })

  let unauthStatus = 0
  let badHostStatus = 0
  let authedRejected: boolean | undefined
  let ran = false

  app.plugin({
    name: 'px-route-caller',
    inject: ['connection'],
    apply(ctx: any) {
      ran = true
      const makeRes = (onStatus: (code: number) => void) => ({
        writeHead: (code: number) => onStatus(code),
        end: () => {}
      })
      assert.equal(
        rejectUnauthenticatedRequest(
          { method: 'GET', url: '/dsh-px-test', headers: { host: '127.0.0.1:4321' } },
          makeRes((code) => {
            unauthStatus = code
          }),
          ctx.connection
        ),
        true
      )
      assert.equal(
        rejectUnauthenticatedRequest(
          {
            method: 'GET',
            url: '/dsh-px-test',
            headers: { host: 'evil.example:4321', cookie: 'dsh_session=valid' }
          },
          makeRes((code) => {
            badHostStatus = code
          }),
          ctx.connection
        ),
        true
      )
      authedRejected = rejectUnauthenticatedRequest(
        {
          method: 'GET',
          url: '/dsh-px-test',
          headers: { host: '127.0.0.1:4321', cookie: 'dsh_session=valid' }
        },
        makeRes(() => {
          throw new Error('authenticated loopback request must not be rejected')
        }),
        ctx.connection
      )
    }
  })

  await new Promise((r) => setTimeout(r, 20))
  assert.equal(ran, true)
  assert.equal(unauthStatus, 401)
  assert.equal(badHostStatus, 403)
  assert.equal(authedRejected, false)
})

test('Cordis 4.2 context safely resolves absent optional services via getHostService and emits channels settings', async () => {
  const app = new Context()
  let settingsSignals = 0
  let missingResult: unknown = 'sentinel'
  let channelsRan = false

  app.on('px/channels-settings' as any, () => {
    settingsSignals += 1
  })
  app.plugin({
    name: 'px-optional-lookup',
    inject: [],
    apply(ctx: any) {
      missingResult = getHostService(ctx, 'pxUnregisteredOptionalService')
    }
  })
  app.plugin({
    name: 'px-channel-settings-caller',
    inject: [],
    async apply(ctx: any) {
      await applyChannels(ctx, { channelSettings: true })
      channelsRan = true
    }
  })

  await new Promise((r) => setTimeout(r, 20))
  assert.equal(missingResult, undefined)
  assert.equal(channelsRan, true)
  assert.equal(settingsSignals, 1)
})

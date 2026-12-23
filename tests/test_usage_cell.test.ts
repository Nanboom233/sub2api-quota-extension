import { nextTick } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import AccountUsageCell from '@/components/account/AccountUsageCell.vue'
import UsageProgressBar from '@/components/account/UsageProgressBar.vue'
import { buildAccountUsageRefreshKey, buildGeminiNativeUsageRefreshKey } from '@/utils/accountUsageRefresh'
import { i18n } from '@/i18n'
import type { Account, AccountUsageInfo, UsageProgress } from '@/types'

const { getUsage } = vi.hoisted(() => ({ getUsage: vi.fn() }))
vi.mock('@/api/admin', () => ({ adminAPI: { accounts: { getUsage } } }))
vi.mock('vue-i18n', async () => ({
  ...await vi.importActual<typeof import('vue-i18n')>('vue-i18n'),
  useI18n: () => ({ t: (key: string, values?: { time?: string }) => values?.time ? `${key} ${values.time}` : key }),
}))

const bodyTip = () => document.body.querySelector<HTMLElement>('[role="tooltip"]')

function utcTest(name: string, run: () => Promise<void>) {
  it(name, async () => {
    const locale = i18n.global.locale.value
    const tz = process.env.TZ
    try {
      i18n.global.locale.value = 'en'
      process.env.TZ = 'UTC'
      await run()
    } finally {
      i18n.global.locale.value = locale
      if (tz === undefined) delete process.env.TZ
      else process.env.TZ = tz
    }
  })
}

async function withWrapper(wrapper: VueWrapper, run: () => Promise<void>) {
  try {
    await run()
  } finally {
    wrapper.unmount()
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok
    reject = fail
  })
  return { promise, resolve, reject }
}

const upstreamTitle = 'admin.accounts.usageWindow.upstreamQuota'
const scriptTitle = 'admin.accounts.quotaScript.label'
const progress = (utilization: number): UsageProgress => ({ utilization, resets_at: null, remaining_seconds: 0 })
const usage = (fields: Partial<AccountUsageInfo>): AccountUsageInfo => ({
  updated_at: null, five_hour: null, seven_day: null, seven_day_sonnet: null, ...fields,
})
const account = (id: number, baseURL = 'https://quota.example/v1'): Account => ({
  id, name: 'quota fixture', platform: 'openai', type: 'apikey', status: 'active',
  credentials: { base_url: baseURL }, concurrency: 1, priority: 1,
  quota_limit: 100, quota_used: 50,
} as Account)

describe('Gemini API-key usage refresh key', () => {
  const fixture: Account = {
    ...account(98020, 'https://generativelanguage.googleapis.com'),
    platform: 'gemini',
    updated_at: '2026-11-29T00:00:00Z',
    last_used_at: '2026-11-29T00:01:00Z',
    credentials: {
      base_url: 'https://generativelanguage.googleapis.com',
      tier_id: 'aistudio_free',
    },
  }

  it.each([
    ['tier_id', { credentials: { ...fixture.credentials, tier_id: 'aistudio_paid' } }],
    ['last_used_at', { last_used_at: '2026-11-29T00:02:00Z' }],
  ])('invalidates on %s changes with equal updated_at', (_field, change) => {
    const changed = { ...fixture, ...change }
    expect(changed.updated_at).toBe(fixture.updated_at)
    expect(buildAccountUsageRefreshKey(changed)).not.toBe(buildAccountUsageRefreshKey(fixture))
  })

  it('keeps script accounts stable when last_used_at changes while updating the native Gemini key', () => {
    const scripted = { ...fixture, extra: { quota_script: 'function queryQuota() {}' } }
    const changed = { ...scripted, last_used_at: '2026-11-29T00:02:00Z' }
    const tierChanged = { ...scripted, credentials: { ...scripted.credentials, tier_id: 'aistudio_paid' } }
    expect(buildAccountUsageRefreshKey(changed)).toBe(buildAccountUsageRefreshKey(scripted))
    expect(buildAccountUsageRefreshKey(tierChanged)).toBe(buildAccountUsageRefreshKey(scripted))
    expect(buildGeminiNativeUsageRefreshKey(changed)).not.toBe(buildGeminiNativeUsageRefreshKey(scripted))
    expect(buildGeminiNativeUsageRefreshKey(tierChanged)).not.toBe(buildGeminiNativeUsageRefreshKey(scripted))
    expect(buildGeminiNativeUsageRefreshKey(account(98021))).toBe('')
  })
})

describe('API-key account usage extension', () => {
  beforeEach(() => getUsage.mockReset())

  utcTest('renders native fields, joins batch refresh, and retains local data after silent quota failure', async () => {
    const fixture = account(98001)
    const resetAt = '2099-01-02T03:04:00Z'
    const requestBatchedUsage = vi.fn()
    const wrapper = mount(AccountUsageCell, { attachTo: document.body, props: {
      account: fixture,
      todayStats: { requests: 12, tokens: 300, cost: 1.25, standard_cost: 1.25, user_cost: 1.5 },
      requestBatchedUsage,
      batchedUsage: usage({
        five_hour: { ...progress(10), resets_at: resetAt }, one_day: progress(20), seven_day: progress(30),
        thirty_day: progress(40), quota_total: progress(50), balance: 0,
      }),
    } })
    await withWrapper(wrapper, async () => {
      await flushPromises()
      expect(requestBatchedUsage).toHaveBeenCalledWith(fixture, undefined)
      const remoteBars = wrapper.findAllComponents(UsageProgressBar).filter(bar => bar.attributes('title') === upstreamTitle)
      expect(remoteBars.map(bar => [bar.props('label'), bar.props('utilization')])).toEqual([
        ['5h', 10], ['1d', 20], ['7d', 30], ['30d', 40], ['total', 50],
      ])
      // The reset-time tooltip is teleported to body, so it is closed until hover.
      const resetTrigger = remoteBars[0]!.findAll('span').find(span => span.attributes('tabindex') === '0')!
      expect(bodyTip()).toBeNull()
      expect(resetTrigger.attributes('title')).toBeUndefined()
      for (const [open, close] of [['mouseenter', 'mouseleave'], ['focusin', 'focusout']]) {
        await resetTrigger.trigger(open)
        expect(bodyTip()?.textContent).toContain('dashboard.platformQuota.resetsAt 01/02/2099, 03:04')
        await resetTrigger.trigger(close)
        expect(bodyTip()).toBeNull()
      }

      // A bar without a reset time renders no reset trigger, so it has no
      // focusable span and no tooltip.
      expect(remoteBars[1]!.find('span[tabindex]').exists()).toBe(false)
      await remoteBars[1]!.trigger('mouseenter')
      expect(bodyTip()).toBeNull()
      expect(wrapper.find(`span[title="${upstreamTitle}"]`).text()).toBe('USD 0.00')
      expect(wrapper.text()).toContain('12 req')
      await wrapper.setProps({ manualRefreshToken: 1 })
      expect(requestBatchedUsage).toHaveBeenLastCalledWith(fixture, { force: true })
      await wrapper.setProps({ batchedUsage: usage({}) })
      expect(wrapper.findAll('p')).toHaveLength(0)
      expect(wrapper.text()).not.toContain('common.error')
      expect(wrapper.text()).not.toContain(scriptTitle)
      expect(wrapper.text()).toContain('12 req')
      expect(wrapper.findAllComponents(UsageProgressBar).map(bar => [bar.props('label'), bar.props('utilization')])).toEqual([['total', 50]])
    })
  })

  it('flips the reset tooltip below the trigger when the viewport top leaves no room', async () => {
    const resetAt = '2099-01-02T03:04:00Z'
    const wrapper = mount(UsageProgressBar, {
      attachTo: document.body,
      props: { label: '5h', color: 'indigo', utilization: 10, resetsAt: resetAt },
    })
    let top = 10
    const rectOf = (element: Element) => element.getAttribute('role') === 'tooltip'
      ? { width: 160, height: 40, top: 0, bottom: 40, left: 0, right: 160 }
      : { width: 32, height: 16, top, bottom: top + 16, left: 100, right: 132 }
    const rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      return { ...rectOf(this), x: 0, y: 0, toJSON: () => ({}) } as DOMRect
    })
    try {
      await flushPromises()
      const trigger = wrapper.get('span[tabindex="0"]')
      await trigger.trigger('mouseenter')
      await nextTick()
      const tip = bodyTip()!
      expect(parseFloat(tip.style.top)).toBeGreaterThanOrEqual(26)
      await trigger.trigger('mouseleave')
      top = 200
      await trigger.trigger('mouseenter')
      await nextTick()
      expect(parseFloat(bodyTip()!.style.top)).toBeLessThan(200)
    } finally {
      rectSpy.mockRestore()
      wrapper.unmount()
    }
  })

  utcTest('closes the reset tooltip when utilization becomes unknown and keeps it closed on recovery', async () => {
    const resetAt = '2099-01-02T03:04:00Z'
    const wrapper = mount(UsageProgressBar, {
      attachTo: document.body,
      props: { label: '5h', color: 'indigo', utilization: 25, resetsAt: resetAt, utilizationUnknown: false },
    })
    await withWrapper(wrapper, async () => {
      await wrapper.get('span[tabindex="0"]').trigger('mouseenter')
      await nextTick()
      expect(bodyTip()?.textContent).toContain('dashboard.platformQuota.resetsAt 01/02/2099, 03:04')

      await wrapper.setProps({ utilizationUnknown: true })
      await nextTick()
      expect(wrapper.find('span[tabindex="0"]').exists()).toBe(false)
      expect(bodyTip()).toBeNull()

      await wrapper.setProps({ utilizationUnknown: false })
      await nextTick()
      expect(wrapper.find('span[tabindex="0"]').exists()).toBe(true)
      expect(bodyTip()).toBeNull()
    })
  })

  it('loads eligible API-key rows and refreshes after manual or saved key changes', async () => {
    getUsage.mockResolvedValueOnce(usage({ balance: 25 }))
      .mockResolvedValueOnce(usage({ balance: 30 }))
      .mockResolvedValueOnce(usage({ balance: 35 }))
    const fixture = { ...account(98002), updated_at: '2026-10-28T00:00:00Z' }
    const wrapper = mount(AccountUsageCell, { props: { account: fixture } })
    await withWrapper(wrapper, async () => {
      await flushPromises()
      expect(getUsage).toHaveBeenCalledWith(98002)
      expect(wrapper.text()).toContain('USD 25.00')
      await wrapper.setProps({ manualRefreshToken: 1 })
      await flushPromises()
      expect(getUsage).toHaveBeenCalledTimes(2)
      expect(wrapper.text()).toContain('USD 30.00')
      await wrapper.setProps({ account: { ...fixture, updated_at: '2026-10-28T00:01:00Z' } })
      await flushPromises()
      expect(getUsage).toHaveBeenCalledTimes(3)
      expect(wrapper.text()).toContain('USD 35.00')
    })
    const noTarget = mount(AccountUsageCell, { props: { account: account(98003, '') } })
    await withWrapper(noTarget, async () => {
      await flushPromises()
      expect(getUsage).toHaveBeenCalledTimes(3)
    })
  })

  it('asks the parent to discard a removed script on remount without publishing its old balance', async () => {
    const requestBatchedUsage = vi.fn()
    const fixture = account(98008, '')
    const wrapper = mount(AccountUsageCell, {
      props: { account: fixture, requestBatchedUsage, batchedUsage: usage({ balance: 17 }) },
    })
    await withWrapper(wrapper, async () => {
      await flushPromises()
      expect(requestBatchedUsage).toHaveBeenCalledWith(fixture, undefined)
      expect(wrapper.emitted('usage-loaded')).toBeUndefined()
      await wrapper.setProps({ batchedUsage: null })
      expect(wrapper.text()).not.toContain('USD 17.00')
      expect(getUsage).not.toHaveBeenCalled()
    })
  })

  it('keeps multi-protocol rows on their native quota cells', async () => {
    const requestBatchedUsage = vi.fn()
    const wrapper = mount(AccountUsageCell, {
      props: { account: { ...account(98004), platform: 'kimi' }, requestBatchedUsage },
      global: { stubs: { CNProviderQuotaCell: true, CNProviderBalanceCell: true, OllamaCloudUsageCell: true, OpenCodeGoUsageCell: true } },
    })
    await withWrapper(wrapper, async () => {
      await flushPromises()
      expect(requestBatchedUsage).not.toHaveBeenCalled()
      expect(getUsage).not.toHaveBeenCalled()
    })
  })

  it('renders native provider cell alongside custom quota sibling and single local block', async () => {
    const fixture = { ...account(98006), platform: 'kimi', extra: { quota_script: 'function queryQuota(){}' } } as Account
    const requestBatchedUsage = vi.fn()
    const wrapper = mount(AccountUsageCell, {
      props: { account: fixture, requestBatchedUsage, batchedUsage: usage({ balance: -2, balance_unit: 'credits' }),
        todayStats: { requests: 12, tokens: 300, cost: 1.25, standard_cost: 1.25, user_cost: 1.5 } },
      global: { stubs: { CNProviderQuotaCell: true, CNProviderBalanceCell: true } },
    })
    await withWrapper(wrapper, async () => {
      await flushPromises()
      expect(requestBatchedUsage).toHaveBeenCalledWith(fixture, undefined)
      expect(wrapper.find('c-n-provider-quota-cell-stub').exists()).toBe(true)
      expect(wrapper.text().split(scriptTitle)).toHaveLength(2)
      expect(wrapper.find(`span[title="${upstreamTitle}"]`).text()).toBe('credits -2.00')
      expect(wrapper.findAll('[title="usage.accountBilled"]')).toHaveLength(1)
      await wrapper.setProps({ batchedUsage: usage({ error: 'Script failed' }) })
      expect(wrapper.text()).toContain(scriptTitle + 'Script failed')
      expect(wrapper.find('c-n-provider-quota-cell-stub').exists()).toBe(true)
      expect(wrapper.text()).toContain('12 req')
      expect(wrapper.findAllComponents(UsageProgressBar).map(bar => bar.props('label'))).toEqual(['total'])
      await wrapper.setProps({ batchedUsageError: 'Batch transport failed' })
      expect(wrapper.text()).toContain(scriptTitle + 'Batch transport failed')
      expect(wrapper.text()).not.toContain('Script failed')
    })
  })

  it('isolates official Gemini passive usage from custom script results, refreshes, and errors', async () => {
    const stalePassive = deferred<AccountUsageInfo>()
    getUsage
      .mockReturnValueOnce(stalePassive.promise)
      .mockResolvedValueOnce(usage({ gemini_pro_daily: progress(25) }))
      .mockResolvedValueOnce(usage({ gemini_pro_daily: progress(60) }))
      .mockRejectedValueOnce(new Error('passive db failure'))
      .mockResolvedValueOnce(usage({ gemini_pro_daily: progress(15) }))
    const requestBatchedUsage = vi.fn()
    const fixture: Account = {
      ...account(98240, 'https://generativelanguage.googleapis.com'),
      platform: 'gemini',
      updated_at: '2026-11-30T00:00:00Z',
      last_used_at: '2026-11-30T00:01:00Z',
      credentials: {
        base_url: 'https://generativelanguage.googleapis.com',
        tier_id: 'aistudio_paid',
      },
      extra: { quota_script: 'function queryQuota(){ return { balance: 0 } }' },
    }
    const wrapper = mount(AccountUsageCell, {
      props: {
        account: fixture,
        requestBatchedUsage,
        batchedUsage: usage({ five_hour: progress(40), balance: 0 }),
        todayStats: { requests: 8, tokens: 120, cost: 0.5, standard_cost: 0.5 },
      },
    })
    await withWrapper(wrapper, async () => {
      await flushPromises()
      // While the initial passive request is still pending, never derive unlimited from the script response.
      expect(wrapper.text()).not.toContain('admin.accounts.gemini.rateLimit.unlimited')
      expect(requestBatchedUsage).toHaveBeenCalledTimes(1)
      expect(getUsage).toHaveBeenCalledTimes(1)
      expect(getUsage).toHaveBeenLastCalledWith(98240, 'passive', false)

      // Advance last_used_at before stalePassive settles: only native passive refreshes, script does not rerun.
      const usedNext = { ...fixture, last_used_at: '2026-11-30T00:02:00Z' }
      await wrapper.setProps({ account: usedNext })
      await flushPromises()
      stalePassive.resolve(usage({ gemini_pro_daily: progress(99) }))
      await flushPromises()

      expect(requestBatchedUsage).toHaveBeenCalledTimes(1)
      expect(getUsage).toHaveBeenCalledTimes(2)
      expect(getUsage).toHaveBeenLastCalledWith(98240, 'passive', false)
      expect(wrapper.text()).toContain('admin.accounts.gemini.quotaPolicy.simulatedNote')
      expect(wrapper.find(`span[title="${upstreamTitle}"]`).text()).toBe('USD 0.00')
      expect(wrapper.findAll('[title="usage.accountBilled"]')).toHaveLength(1)
      const bars = wrapper.findAllComponents(UsageProgressBar)
      expect(bars.map(bar => [bar.props('label'), bar.props('utilization')])).toEqual([
        ['pro', 25],
        ['total', 50],
        ['5h', 40],
      ])

      // Tier change also refreshes only native passive Gemini usage without rerunning the script.
      const tierNext = {
        ...usedNext,
        credentials: { ...usedNext.credentials, tier_id: 'aistudio_free' },
      }
      await wrapper.setProps({ account: tierNext })
      await flushPromises()
      expect(requestBatchedUsage).toHaveBeenCalledTimes(1)
      expect(getUsage).toHaveBeenCalledTimes(3)
      expect(wrapper.findAllComponents(UsageProgressBar)[0]?.props('utilization')).toBe(60)

      // Script transport failure with usageInfo == null stays in the script sibling, never in native Gemini or triggering passive fallback.
      await wrapper.setProps({ batchedUsage: null, batchedUsageError: 'Script transport error' })
      await flushPromises()
      expect(getUsage).toHaveBeenCalledTimes(3)
      expect(wrapper.text()).toContain(scriptTitle + 'Script transport error')
      expect(wrapper.text()).not.toContain('common.error')
      expect(wrapper.findAll('p').map(p => p.text())).toEqual([
        '* admin.accounts.gemini.quotaPolicy.simulatedNote', scriptTitle, 'Script transport error',
      ])
      expect(wrapper.findAllComponents(UsageProgressBar)[0]?.props('utilization')).toBe(60)

      // Native passive failure stays in the native Gemini block without deriving unlimited or clearing the script sibling.
      const failedPassiveNext = { ...tierNext, last_used_at: '2026-11-30T00:03:00Z' }
      await wrapper.setProps({
        account: failedPassiveNext,
        batchedUsage: usage({ balance: 9 }),
        batchedUsageError: null,
      })
      await flushPromises()
      expect(wrapper.text()).toContain('common.error')
      expect(wrapper.findAll('p').map(p => p.text())).toEqual([scriptTitle])
      expect(wrapper.text()).not.toContain('admin.accounts.gemini.rateLimit.unlimited')
      expect(wrapper.find(`span[title="${upstreamTitle}"]`).text()).toBe('USD 9.00')

      // Removing quota_script clears separate passive state and resumes active usage refresh.
      const unscripted = { ...failedPassiveNext, extra: {} }
      await wrapper.setProps({ account: unscripted })
      await flushPromises()
      expect(requestBatchedUsage).toHaveBeenCalledTimes(2)
      expect(requestBatchedUsage).toHaveBeenLastCalledWith(unscripted, { force: true })
      await wrapper.setProps({ batchedUsage: usage({ gemini_pro_daily: progress(15) }) })
      await flushPromises()
      expect(wrapper.text()).not.toContain('common.error')
      expect(wrapper.text()).not.toContain(scriptTitle)
      expect(wrapper.findAllComponents(UsageProgressBar).map(bar => [bar.props('label'), bar.props('utilization')])).toEqual([
        ['pro', 15],
      ])
    })
  })

  it('preserves Ollama ineligibility reasons and avoids duplicate placeholders on Ollama and ineligible multi-protocol rows', async () => {
    const requestBatchedUsage = vi.fn()
    const ollamaWithReason: Account = {
      ...account(98241, ''),
      platform: 'ollama_cloud',
      quota_limit: undefined,
      quota_used: undefined,
      extra: { quota_script: 'function queryQuota(){}' },
      ollama_cloud_usage: {
        account_id: 98241,
        eligible: false,
        eligible_reason: 'not_official_base_url',
        configured: false,
        auto_refresh_enabled: false,
        encryption_key_configured: true,
      },
    } as Account
    const reasonWrapper = mount(AccountUsageCell, {
      props: { account: ollamaWithReason, requestBatchedUsage, batchedUsage: usage({ balance: 0 }) },
    })
    await withWrapper(reasonWrapper, async () => {
      await flushPromises()
      expect(reasonWrapper.get('[data-testid="ollama-cloud-usage-ineligible"]').text())
        .toBe('admin.accounts.ollamaCloud.eligibleReason.not_official_base_url')
      expect(reasonWrapper.find(`span[title="${upstreamTitle}"]`).text()).toBe('USD 0.00')
      expect(reasonWrapper.text()).not.toContain('-')
    })

    const ollamaReasonless: Account = {
      ...ollamaWithReason,
      id: 98242,
      ollama_cloud_usage: {
        account_id: 98242,
        eligible: false,
        configured: false,
        auto_refresh_enabled: false,
        encryption_key_configured: true,
      },
    } as Account
    const reasonlessWrapper = mount(AccountUsageCell, {
      props: { account: ollamaReasonless, requestBatchedUsage, batchedUsage: usage({}) },
    })
    await withWrapper(reasonlessWrapper, async () => {
      await flushPromises()
      expect(reasonlessWrapper.text()).toBe('-')
      await reasonlessWrapper.setProps({ batchedUsage: null, batchedUsageLoading: true })
      expect(reasonlessWrapper.get('[role="status"]').isVisible()).toBe(true)
      expect(reasonlessWrapper.text()).toBe('')
      await reasonlessWrapper.setProps({ batchedUsage: usage({ balance: 0 }), batchedUsageLoading: false })
      expect(reasonlessWrapper.find('[role="status"]').exists()).toBe(false)
      expect(reasonlessWrapper.text()).toBe(scriptTitle + 'USD 0.00')
    })

    const ineligibleCN: Account = {
      ...account(98243, ''),
      platform: 'zhipu',
      quota_limit: undefined,
      quota_used: undefined,
      credentials: { account_mode: 'payg' },
      extra: { quota_script: 'function queryQuota(){}' },
    } as Account
    const cnWrapper = mount(AccountUsageCell, {
      props: { account: ineligibleCN, requestBatchedUsage, batchedUsage: usage({}) },
      global: { stubs: { CNProviderQuotaCell: true, CNProviderBalanceCell: true } },
    })
    await withWrapper(cnWrapper, async () => {
      await flushPromises()
      expect(cnWrapper.text()).toBe('-')
      await cnWrapper.setProps({ batchedUsage: usage({ balance: 0 }) })
      expect(cnWrapper.text()).toBe(scriptTitle + 'USD 0.00')
    })
  })

  it('discards an old configuration response and fetches the saved script change', async () => {
    const old = deferred<AccountUsageInfo>()
    getUsage.mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce(usage({ balance: 7 }))
    const fixture = { ...account(98007), extra: { quota_script: 'function queryQuota(){return {balance:1}}' } }
    const wrapper = mount(AccountUsageCell, { props: { account: fixture } })
    await withWrapper(wrapper, async () => {
      await flushPromises()
      await wrapper.setProps({ account: { ...fixture, extra: { quota_script: 'function queryQuota(){return {balance:7}}' } } })
      await flushPromises()
      expect(getUsage).toHaveBeenCalledTimes(2)
      expect(wrapper.text()).toContain('USD 7.00')
      old.resolve(usage({ balance: 1 }))
      await flushPromises()
      expect(wrapper.text()).not.toContain('USD 1.00')
      expect(wrapper.text()).toContain('USD 7.00')
    })
  })

  it('retains the native placeholder when a remote response has no displayable data', async () => {
    const wrapper = mount(AccountUsageCell, { props: {
      account: { ...account(98005), quota_limit: undefined, quota_used: undefined },
      requestBatchedUsage: vi.fn(),
      batchedUsage: usage({}),
    } })
    await withWrapper(wrapper, async () => {
      await flushPromises()
      expect(wrapper.text()).toBe('-')
      await wrapper.setProps({ batchedUsage: usage({ balance: 0 }) })
      expect(wrapper.text()).toBe('USD 0.00')
    })
  })

  it.each([
    ['anthropic', 'oauth'], ['anthropic', 'setup-token'], ['gemini', 'oauth'],
  ])('keeps %s %s snapshot refresh passive and ignores unrelated metadata', async (platform, type) => {
    getUsage.mockResolvedValue(usage({ five_hour: progress(21), seven_day: progress(31) }))
    const fixture = { ...account(98100 + (platform === 'gemini' ? 2 : type === 'oauth' ? 0 : 1)),
      platform, type, extra: {}, credentials: {} } as Account
    const wrapper = mount(AccountUsageCell, { props: { account: fixture },
      global: { stubs: { ClaudeResetCreditsCell: true, AccountQuotaInfo: true } } })
    await withWrapper(wrapper, async () => {
      await flushPromises()
      const changed = { ...fixture, last_used_at: '2026-11-21T01:00:00Z',
        extra: { passive_usage_sampled_at: '2026-11-21T01:00:00Z', session_window_utilization: 0.4 } }
      await wrapper.setProps({ account: changed })
      await flushPromises()
      expect(getUsage).toHaveBeenCalledTimes(2)
      expect(getUsage).toHaveBeenLastCalledWith(...(platform === 'anthropic'
        ? [fixture.id, 'passive', false] : [fixture.id]))
      await wrapper.setProps({ account: { ...changed, updated_at: 'unrelated',
        extra: { ...changed.extra, unrelated: true } } })
      await flushPromises()
      expect(getUsage).toHaveBeenCalledTimes(2)
    })
  })

  it('keeps unchanged configuration and refreshes after a connection edit', async () => {
    const fixture = { ...account(98103), credentials: { base_url: 'https://quota.example/v1',
      header_overrides: { B: '2', A: '1' } } }
    getUsage.mockResolvedValueOnce(usage({ balance: 11 })).mockResolvedValueOnce(usage({ balance: 12 }))
    const wrapper = mount(AccountUsageCell, { props: { account: fixture } })
    await withWrapper(wrapper, async () => {
      await flushPromises()
      await wrapper.setProps({ account: { ...fixture,
        credentials: { ...fixture.credentials, header_overrides: { A: '1', B: '2' } } } })
      await flushPromises()
      expect(getUsage).toHaveBeenCalledTimes(1)
      expect(wrapper.text()).toContain('USD 11.00')
      await wrapper.setProps({ account: { ...fixture, proxy_id: 9 } })
      await flushPromises()
      expect(getUsage).toHaveBeenCalledTimes(2)
      expect(wrapper.text()).toContain('USD 12.00')
    })
  })

  it('rejects an obsolete failure and clears state when a script row stops qualifying', async () => {
    const old = deferred<AccountUsageInfo>()
    getUsage.mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce(usage({ balance: 17 }))
    const fixture = { ...account(98104, ''), extra: { quota_script: 'old script' } }
    const wrapper = mount(AccountUsageCell, { props: { account: fixture } })
    await withWrapper(wrapper, async () => {
      await flushPromises()
      await wrapper.setProps({ account: { ...fixture, extra: { quota_script: 'saved script' } } })
      await flushPromises()
      old.reject(new Error('obsolete failure'))
      await flushPromises()
      expect(wrapper.text()).toContain('USD 17.00')
      expect(wrapper.text()).not.toContain('common.error')
      await wrapper.setProps({ account: { ...fixture, extra: {} } })
      await flushPromises()
      expect(getUsage).toHaveBeenCalledTimes(2)
      expect(wrapper.text()).not.toContain('USD 17.00')
    })
  })

  async function withOffscreenCell(
    fixture: Account,
    run: (wrapper: VueWrapper<InstanceType<typeof AccountUsageCell>>, enterViewport: () => Promise<void>) => Promise<void>,
  ) {
    vi.stubGlobal('matchMedia', (query: string): MediaQueryList => ({
      matches: false, media: query, addEventListener: vi.fn(), removeEventListener: vi.fn(),
      onchange: null, addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
    }))
    let enterViewport!: () => Promise<void>
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private notify: (entries: Partial<IntersectionObserverEntry>[]) => void) {}
      observe(target: Element) {
        enterViewport = async () => {
          this.notify([{ target, isIntersecting: true }])
          await flushPromises()
        }
      }
      disconnect() {}
    })
    try {
      const wrapper = mount(AccountUsageCell, { props: { account: fixture } })
      await withWrapper(wrapper, async () => {
        await flushPromises()
        expect(getUsage).not.toHaveBeenCalled()
        await run(wrapper, enterViewport)
      })
    } finally {
      vi.unstubAllGlobals()
    }
  }

  it('refreshes saved API-key configuration immediately outside the mobile viewport', async () => {
    getUsage.mockResolvedValue(usage({ balance: 23 }))
    const fixture = account(98105)
    await withOffscreenCell(fixture, async (wrapper, enterViewport) => {
      await wrapper.setProps({ account: { ...fixture, updated_at: 'saved' } })
      await flushPromises()
      expect(wrapper.text()).toContain('USD 23.00')
      await enterViewport()
      expect(getUsage).toHaveBeenCalledTimes(1)
    })
  })

  it.each([
    ['pending script save', 98107],
    ['rejected script save', 98108],
    ['manual refresh', 98109],
  ] as const)('does not repeat an offscreen %s on viewport entry', async (action, id) => {
    const first = deferred<AccountUsageInfo>()
    getUsage.mockReturnValueOnce(first.promise).mockResolvedValueOnce(usage({ balance: 8 }))
    const fixture: Account = { ...account(id), platform: 'gemini', extra: { quota_script: 'old' } }
    await withOffscreenCell(fixture, async (wrapper, enterViewport) => {
      if (action === 'manual refresh') {
        await wrapper.setProps({ manualRefreshToken: 1 })
      } else {
        await wrapper.setProps({ account: { ...fixture, extra: { quota_script: 'new' } } })
      }
      await flushPromises()
      expect(getUsage.mock.calls).toEqual([[id]])
      const rejected = action === 'rejected script save'
      if (rejected) {
        first.reject(new Error('Script transport failed'))
        await flushPromises()
        expect(wrapper.text()).toContain(scriptTitle + 'common.error')
      }
      await enterViewport()
      if (!rejected) {
        first.resolve(usage({ balance: 7 }))
        await flushPromises()
      }
      expect(getUsage).toHaveBeenCalledTimes(1)
      expect(wrapper.text()).toContain(scriptTitle + (rejected ? 'common.error' : 'USD 7.00'))
    })
  })

  it('keeps native Gemini usage deferred after an offscreen script save', async () => {
    const fixture: Account = {
      ...account(98110, 'https://generativelanguage.googleapis.com'),
      platform: 'gemini',
      extra: { quota_script: 'old' },
    }
    const script = deferred<AccountUsageInfo>()
    getUsage.mockReturnValueOnce(script.promise)
      .mockResolvedValueOnce(usage({ gemini_pro_daily: progress(25) }))
    await withOffscreenCell(fixture, async (wrapper, enterViewport) => {
      await wrapper.setProps({ account: { ...fixture, extra: { quota_script: 'new' } } })
      await flushPromises()
      expect(getUsage.mock.calls).toEqual([[fixture.id]])
      await enterViewport()
      script.resolve(usage({ balance: 7 }))
      await flushPromises()
      expect(getUsage.mock.calls).toEqual([[fixture.id], [fixture.id, 'passive', false]])
      expect(wrapper.text()).toContain(scriptTitle + 'USD 7.00')
      expect(wrapper.findAllComponents(UsageProgressBar)[0]?.props('utilization')).toBe(25)
    })
  })

  it.each(['success', 'failure'])('rejects an active-query %s after the native snapshot changes', async outcome => {
    const old = deferred<AccountUsageInfo>()
    getUsage.mockResolvedValueOnce(usage({ five_hour: progress(10) }))
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce(usage({ five_hour: progress(80) }))
    const fixture = { ...account(98106), platform: 'anthropic', type: 'oauth', credentials: {} } as Account
    const wrapper = mount(AccountUsageCell, { props: { account: fixture }, global: { stubs: {
      ClaudeResetCreditsCell: { template: '<div><slot name="pre-actions" /></div>' },
    } } })
    await withWrapper(wrapper, async () => {
      await flushPromises()
      await wrapper.get('button').trigger('click')
      expect(getUsage).toHaveBeenLastCalledWith(fixture.id, 'active', true)
      await wrapper.setProps({ account: { ...fixture, last_used_at: 'new passive snapshot' } })
      await flushPromises()
      if (outcome === 'success') {
        old.resolve(usage({ five_hour: progress(1) }))
      } else {
        old.reject(new Error('obsolete active query'))
      }
      await flushPromises()
      expect(wrapper.getComponent(UsageProgressBar).props('utilization')).toBe(80)
      expect(wrapper.text()).not.toContain('common.error')
      expect(wrapper.attributes('aria-busy')).toBe('false')
    })
  })
})

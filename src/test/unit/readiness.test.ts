import { describe, expect, it } from 'vitest'
import { approvePrompt, formatReadinessLines, serviceApproval } from '../../login/readiness.js'

const allowances = (needsUpdate: boolean, isApproved: boolean) =>
  ({ needsUpdate, currentAllowances: { isApproved } }) as Parameters<typeof serviceApproval>[0]

describe('serviceApproval', () => {
  it('separates a limited approval from a missing one', () => {
    expect(serviceApproval(allowances(false, true))).toBe('approved')
    expect(serviceApproval(allowances(true, true))).toBe('limited')
    expect(serviceApproval(allowances(true, false))).toBe('none')
  })
})

describe('formatReadinessLines', () => {
  it('fails a limited approval without calling it missing', () => {
    const lines = formatReadinessLines({ serviceApproval: 'limited', depositUsdfc: 1n }, true)
    expect(lines[1]).toContain('✗')
    expect(lines[1]).toContain('storage service approved with limits (uploads need unlimited)')
  })
})

describe('approvePrompt', () => {
  it('asks to lift limits when the service is approved with limits', () => {
    expect(approvePrompt('limited')).toBe('Lift the limits in the console:')
    expect(approvePrompt('none')).toBe('Approve the storage service in the console:')
  })
})

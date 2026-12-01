import { isIP } from 'node:net'
import { errorCodes, ZToolsError } from './errors.js'

export interface NetworkAdapterInfo {
  id: string
  name: string
  description: string
  status: string
  mac: string
  linkSpeed: string
  speedMbps: number
  ipv4: string
  ipv6: string
  prefixLength: number | null
  netmask: string
  gateway: string
  dns: string
  dnsServers: string[]
  dhcpEnabled: boolean | null
  mtu: number | null
}

export type NetworkAdapterRequest =
  | { action: 'listAdapters' }
  | { action: 'setDns'; adapterName: string; primaryDns: string; secondaryDns?: string }
  | { action: 'flushDns' }

function invalid(message: string): never {
  throw new ZToolsError(errorCodes.invalidRequest, message)
}

function isSafeAdapterName(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 120 || value !== trimmed) return false
  if (/^[-*]/.test(trimmed)) return false
  return !/[;&|`$<>\\"\r\n\0]/.test(trimmed)
}

export function validateNetworkAdapterRequest(value: unknown): asserts value is NetworkAdapterRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    invalid('Invalid network adapter request')
  }
  const req = value as Record<string, unknown>
  if (typeof req.action !== 'string') {
    invalid('Network adapter action must be a string')
  }
  const allowedFields: Record<string, { required: string[]; optional: string[] }> = {
    listAdapters: { required: [], optional: [] },
    setDns: { required: ['adapterName', 'primaryDns'], optional: ['secondaryDns'] },
    flushDns: { required: [], optional: [] }
  }
  const spec = Object.hasOwn(allowedFields, req.action) ? allowedFields[req.action] : undefined
  if (!spec) {
    invalid(`Unsupported network adapter action: ${req.action}`)
  }
  const allAllowed = new Set(['action', ...spec.required, ...spec.optional])
  if (Object.keys(req).some(key => !allAllowed.has(key))) {
    invalid('Unexpected fields in network adapter request')
  }
  if (spec.required.some(key => !(key in req))) {
    invalid('Missing required fields in network adapter request')
  }

  if (req.action === 'setDns') {
    if (!isSafeAdapterName(req.adapterName)) {
      invalid('Invalid network adapter name')
    }
    if (typeof req.primaryDns !== 'string') {
      invalid('Primary DNS must be a string')
    }
    const primary = req.primaryDns.trim()
    if (primary !== '' && isIP(primary) !== 4) {
      invalid('Primary DNS must be a valid IPv4 address or empty string for DHCP')
    }
    if (req.secondaryDns !== undefined) {
      if (typeof req.secondaryDns !== 'string') {
        invalid('Secondary DNS must be a string')
      }
      const secondary = req.secondaryDns.trim()
      if (secondary !== '') {
        if (!primary) {
          invalid('Secondary DNS cannot be set when restoring DHCP')
        }
        if (isIP(secondary) !== 4) {
          invalid('Secondary DNS must be a valid IPv4 address')
        }
        if (secondary === primary) {
          invalid('Secondary DNS must differ from primary DNS')
        }
      }
    }
  }
}

/**
 * Copyright (c) 2026 Red Hat, Inc.
 * This program and the accompanying materials are made
 * available under the terms of the Eclipse Public License 2.0
 * which is available at https://www.eclipse.org/legal/epl-2.0/
 *
 * SPDX-License-Identifier: EPL-2.0
 *
 * Contributors:
 *   Red Hat, Inc. - initial API and implementation
 */

import * as net from 'node:net'
import { KubeConfig } from '@kubernetes/client-node'

const SUPPORTED_PROXY_PROTOCOLS = new Set(['http:', 'https:'])

// Loopback ranges that are never proxied (same exception as kubectl/oc, Go's httpproxy).
const LOOPBACK_ADDRESSES = new net.BlockList()
LOOPBACK_ADDRESSES.addSubnet('127.0.0.0', 8, 'ipv4')
LOOPBACK_ADDRESSES.addAddress('::1', 'ipv6')

/** Load the default kubeconfig (KUBECONFIG or ~/.kube/config)
 * with the proxy from the environment applied.
 */
export function loadDefaultKubeConfig(): KubeConfig {
  const kubeConfig = new KubeConfig()

  kubeConfig.loadFromDefault()
  applyProxyToKubeConfig(kubeConfig)

  return kubeConfig
}

/**
 * Route a cluster's API traffic through the proxy from the environment
 * by setting its kubeconfig proxy-url. @kubernetes/client-node
 * uses proxy-url for REST calls, watches and websocket exec/attach.
 * An explicit proxy-url in the kubeconfig wins over the environment.
 *
 * @param kubeConfig the kubeconfig to update in place
 * @param clusterName the cluster to update; defaults to the current context's cluster.
 * Does nothing when the cluster is not found.
 */
export function applyProxyToKubeConfig(kubeConfig: KubeConfig, clusterName?: string): void {
  const cluster = clusterName === undefined ? kubeConfig.getCurrentCluster() : kubeConfig.getCluster(clusterName)
  if (!cluster || cluster.proxyUrl) {
    return
  }

  const proxyUrl = getProxyUrlFor(cluster.server)
  if (proxyUrl) {
    kubeConfig.clusters = kubeConfig.clusters.map(c => c.name === cluster.name ? { ...c, proxyUrl } : c)
  }
}

/**
 * The proxy URL to use for requests to the given URL, based on
 * https_proxy/http_proxy and no_proxy. Returns undefined when
 * the request must go directly: no proxy configured, the target is
 * loopback or matches no_proxy.
 *
 * @throws Error when the proxy that applies to the target is not a usable
 * http(s) proxy URL, so a typo does not silently send traffic directly.
 * The message names the variable but never includes its value, which may
 * carry credentials.
 */
export function getProxyUrlFor(url: string): string | undefined {
  let target: URL
  try {
    target = new URL(url)
  } catch {
    return undefined
  }

  const value = readProxyEnv(target.protocol)
  if (!value || bypassesProxy(target)) {
    return undefined
  }

  const proxyUrl = normalizeProxyUrl(value)
  if (!proxyUrl) {
    const name = target.protocol === 'http:' ? 'http_proxy' : 'https_proxy'
    throw new Error(
      `The ${name} (or ${name.toUpperCase()}) environment variable is not a supported proxy URL. ` +
      'Use http://[user:password@]host:port or https://... with a hostname or IPv4 address.')
  }

  return proxyUrl
}

/**
 * Whether the target must be reached directly.
 */
function bypassesProxy(target: URL): boolean {
  const host = target.hostname.replace(/^\[|]$/g, '')

  const family = ipFamily(host)
  if (host === 'localhost' || (family && LOOPBACK_ADDRESSES.check(host, family))) {
    return true
  }

  const port = target.port || defaultPort(target.protocol)
  return readNoProxyEntries().some(entry => matchesNoProxyEntry(host, port, entry))
}

/**
 * Normalize a proxy setting into a URL @kubernetes/client-node
 * can use, or undefined when it is not usable.
 *
 * @internal Exported for tests only; use getProxyUrlFor instead.
 */
export function normalizeProxyUrl(value: string): string | undefined {
  const candidate = value.includes('://') ? value : `http://${value}`
  try {
    const parsed = new URL(candidate)
    // IPv6 literal proxies are not supported: hpagent passes the bracketed
    // hostname ("[::1]") to http.request, which fails DNS lookup (ENOTFOUND).
    // Use a hostname that resolves to the IPv6 address instead.
    if (parsed.hostname.startsWith('[')) {
      return undefined
    }

    if (SUPPORTED_PROXY_PROTOCOLS.has(parsed.protocol) && parsed.hostname) {
      return candidate
    }
  } catch {
    // fall through
  }

  return undefined
}

function ipFamily(host: string): 'ipv4' | 'ipv6' | undefined {
  switch (net.isIP(host)) {
  case 4: return 'ipv4'
  case 6: return 'ipv6'
  default: return undefined
  }
}

function defaultPort(protocol: string): string {
  return protocol === 'http:' ? '80' : '443'
}

function readNoProxyEntries(): string[] {
  return (readEnv('no_proxy') ?? '')
  .split(/[\s,]+/)
  .map(entry => entry.trim().toLowerCase())
  .filter(entry => entry.length > 0)
}

/**
 * Whether one no_proxy entry matches the target. Supported entry forms:
 * "*", "host" (the domain and its subdomains), ".host" / "*.host" (subdomains
 * only, like Go's httpproxy and kubectl), "host:port", an IP address,
 * "[ipv6]:port", and CIDR ranges ("10.0.0.0/8").
 */
function matchesNoProxyEntry(host: string, port: string, entry: string): boolean {
  if (entry === '*') {
    return true
  }

  const hostFamily = ipFamily(host)

  const slashIndex = entry.indexOf('/')
  if (slashIndex !== -1) {
    const network = entry.slice(0, slashIndex)
    const prefix = Number(entry.slice(slashIndex + 1))
    const networkFamily = ipFamily(network)
    if (!hostFamily || hostFamily !== networkFamily || !Number.isInteger(prefix)) {
      return false
    }

    const range = new net.BlockList()
    try {
      range.addSubnet(network, prefix, networkFamily)
    } catch {
      return false
    }

    return range.check(host, hostFamily)
  }

  let entryHost = entry
  let entryPort: string | undefined
  const bracketed = /^\[([^\]]+)](?::(\d+))?$/.exec(entry)
  if (bracketed) {
    entryHost = bracketed[1]
    entryPort = bracketed[2]
  } else if (!net.isIPv6(entry)) {
    const withPort = /^(.*):(\d+)$/.exec(entry)
    if (withPort) {
      entryHost = withPort[1]
      entryPort = withPort[2]
    }
  }

  if (entryPort !== undefined && entryPort !== port) {
    return false
  }

  if (hostFamily) {
    // Compare as addresses, not strings: URL parsing compresses the target's
    // IPv6 address, while the entry may be written in expanded form.
    const entryFamily = ipFamily(entryHost)
    if (!entryFamily) {
      return false
    }

    const address = new net.BlockList()
    address.addAddress(entryHost, entryFamily)
    return address.check(host, hostFamily)
  }

  // A leading "." or "*." matches subdomains only, never the base domain,
  // matching Go's httpproxy and kubectl.
  const subdomainsOnly = /^[.*]/.test(entryHost)
  entryHost = entryHost.replace(/^\*?\./, '')
  if (subdomainsOnly) {
    return host.endsWith(`.${entryHost}`)
  }
  return host === entryHost || host.endsWith(`.${entryHost}`)
}

/**
 * Raw proxy setting for requests to the given target protocol:
 * - https targets: https_proxy
 * - http targets:  http_proxy
 * As in kubectl/oc (Go's httpproxy) and curl, https targets do not
 * fall back to http_proxy.
 *
 * @internal Exported for tests only; use getProxyUrlFor instead.
 */
export function readProxyEnv(targetProtocol = 'https:'): string | undefined {
  return readEnv(targetProtocol === 'http:' ? 'http_proxy' : 'https_proxy')
}

function readEnv(name: string): string | undefined {
  return process.env[name.toLowerCase()] || process.env[name.toUpperCase()] || undefined
}


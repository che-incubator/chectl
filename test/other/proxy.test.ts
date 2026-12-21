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

import { expect } from 'chai'
import { KubeConfig } from '@kubernetes/client-node'
import {
  applyProxyToKubeConfig,
  getProxyUrlFor,
  normalizeProxyUrl,
  readProxyEnv,
} from '../../src/utils/proxy'
import { useCleanProxyEnv } from '../utils/proxy-test-utils'

const PROXY = 'http://proxy.corp:3128'

describe('Proxy env helper', () => {
  useCleanProxyEnv()

  describe('readProxyEnv', () => {
    it('returns undefined when no proxy env vars are set', () => {
      expect(readProxyEnv()).to.be.undefined
    })

    it('returns https_proxy for https targets', () => {
      process.env.https_proxy = PROXY
      expect(readProxyEnv('https:')).to.equal(PROXY)
    })

    it('returns HTTPS_PROXY uppercase value', () => {
      process.env.HTTPS_PROXY = PROXY
      expect(readProxyEnv('https:')).to.equal(PROXY)
    })

    it('prefers the lowercase variable over the uppercase one', () => {
      process.env.https_proxy = 'http://lower:1'
      process.env.HTTPS_PROXY = 'http://upper:2'
      expect(readProxyEnv('https:')).to.equal('http://lower:1')
    })

    it('does not fall back to http_proxy for https targets (kubectl behavior)', () => {
      process.env.http_proxy = PROXY
      expect(readProxyEnv('https:')).to.be.undefined
      process.env.HTTP_PROXY = PROXY
      expect(readProxyEnv('https:')).to.be.undefined
    })

    it('does not use https_proxy for http targets', () => {
      process.env.https_proxy = 'http://secure:1'
      process.env.http_proxy = 'http://plain:2'
      expect(readProxyEnv('http:')).to.equal('http://plain:2')
      delete process.env.http_proxy
      expect(readProxyEnv('http:')).to.be.undefined
    })

    it('treats empty proxy env as unset', () => {
      process.env.https_proxy = ''
      process.env.HTTP_PROXY = ''
      expect(readProxyEnv()).to.be.undefined
    })
  })

  describe('normalizeProxyUrl', () => {
    it('keeps URLs with a supported scheme', () => {
      expect(normalizeProxyUrl('http://proxy.corp:3128')).to.equal('http://proxy.corp:3128')
      expect(normalizeProxyUrl('https://proxy.corp:3128')).to.equal('https://proxy.corp:3128')
      expect(normalizeProxyUrl('socks5://localhost:1080')).to.be.undefined
    })

    it('treats a value without a scheme as http://', () => {
      expect(normalizeProxyUrl('proxy.corp:3128')).to.equal('http://proxy.corp:3128')
      expect(normalizeProxyUrl('10.0.0.1:3128')).to.equal('http://10.0.0.1:3128')
      expect(normalizeProxyUrl('user:secret@proxy.corp:3128')).to.equal('http://user:secret@proxy.corp:3128')
    })

    it('rejects unusable values', () => {
      expect(normalizeProxyUrl('::::')).to.be.undefined
      expect(normalizeProxyUrl('ftp://proxy.corp:21')).to.be.undefined
      expect(normalizeProxyUrl('socks5h://proxy.corp:1080')).to.be.undefined
      expect(normalizeProxyUrl('http://')).to.be.undefined
      expect(normalizeProxyUrl('http://[::1]:3128')).to.be.undefined
      expect(normalizeProxyUrl('[2001:db8::1]:3128')).to.be.undefined
    })
  })

  describe('getProxyUrlFor', () => {
    it('returns the normalized proxy URL', () => {
      process.env.https_proxy = 'proxy.corp:3128'
      expect(getProxyUrlFor('https://api.example.com:6443')).to.equal('http://proxy.corp:3128')
    })

    it('throws for an unusable proxy setting, naming the variable but not its value', () => {
      for (const value of ['::::', 'socks5://user:s3cret@proxy.corp:1080', 'http://[::1]:3128']) {
        process.env.https_proxy = value
        let error: Error | undefined
        try {
          getProxyUrlFor('https://api.example.com:6443')
        } catch (error_) {
          error = error_ as Error
        }

        expect(error, value).to.be.instanceOf(Error)
        expect(error!.message).to.contain('https_proxy')
        expect(error!.message).to.not.contain(value)
        expect(error!.message).to.not.contain('s3cret')
      }
    })

    it('names http_proxy for an unusable setting used by an http target', () => {
      process.env.http_proxy = '::::'
      expect(() => getProxyUrlFor('http://api.example.com:8080')).to.throw(/http_proxy/)
    })

    it('does not throw for an unusable proxy setting when the target bypasses the proxy', () => {
      process.env.https_proxy = '::::'
      process.env.no_proxy = 'api.example.com'
      expect(getProxyUrlFor('https://api.example.com:6443')).to.be.undefined
      expect(getProxyUrlFor('https://127.0.0.1:6443')).to.be.undefined
    })

    it('does not throw for an unusable http_proxy when the target is https', () => {
      process.env.http_proxy = '::::'
      expect(getProxyUrlFor('https://api.example.com:6443')).to.be.undefined
    })

    it('returns undefined for an invalid target URL', () => {
      process.env.https_proxy = PROXY
      expect(getProxyUrlFor('not a url')).to.be.undefined
    })
  })

  describe('getProxyUrlFor: no_proxy and loopback rules', () => {
    // A request is proxied when a proxy URL is resolved for it.
    const shouldProxy = (url: string): boolean => getProxyUrlFor(url) !== undefined

    beforeEach(() => {
      process.env.https_proxy = PROXY
      process.env.http_proxy = PROXY
    })

    it('returns false when no proxy is configured', () => {
      delete process.env.https_proxy
      delete process.env.http_proxy
      expect(shouldProxy('https://api.example.com:6443')).to.be.false
    })

    it('returns true when a proxy is configured and no_proxy does not match', () => {
      expect(shouldProxy('https://api.example.com:6443')).to.be.true
    })

    it('never proxies localhost and loopback addresses', () => {
      expect(shouldProxy('https://localhost:8443')).to.be.false
      expect(shouldProxy('https://127.0.0.1:6443')).to.be.false
      expect(shouldProxy('https://127.1.2.3:6443')).to.be.false
      expect(shouldProxy('https://[::1]:6443')).to.be.false
    })

    it('honors NO_PROXY uppercase', () => {
      process.env.NO_PROXY = 'api.example.com'
      expect(shouldProxy('https://api.example.com:6443')).to.be.false
    })

    it('skips only no_proxy-matched hosts', () => {
      process.env.no_proxy = 'api.example.com'
      expect(shouldProxy('https://api.example.com:6443')).to.be.false
      expect(shouldProxy('https://other.example.com')).to.be.true
    })

    it('splits no_proxy on commas and whitespace', () => {
      process.env.no_proxy = 'a.example.com, b.example.com c.example.com'
      expect(shouldProxy('https://a.example.com')).to.be.false
      expect(shouldProxy('https://b.example.com')).to.be.false
      expect(shouldProxy('https://c.example.com')).to.be.false
      expect(shouldProxy('https://d.example.com')).to.be.true
    })

    it('matches leading-dot and wildcard no_proxy entries', () => {
      process.env.no_proxy = '.example.com,*.example.org'
      expect(shouldProxy('https://api.example.com')).to.be.false
      expect(shouldProxy('https://api.example.org')).to.be.false
    })

    it('matches a bare no_proxy entry against the base domain and its subdomains', () => {
      process.env.no_proxy = 'example.com'
      expect(shouldProxy('https://example.com')).to.be.false
      expect(shouldProxy('https://api.example.com')).to.be.false
    })

    it('does not match a leading-dot no_proxy entry against the base domain (kubectl behavior)', () => {
      process.env.no_proxy = '.example.com'
      expect(shouldProxy('https://example.com')).to.be.true
      expect(shouldProxy('https://api.example.com')).to.be.false
    })

    it('does not match a wildcard no_proxy entry against the base domain (kubectl behavior)', () => {
      process.env.no_proxy = '*.example.org'
      expect(shouldProxy('https://example.org')).to.be.true
      expect(shouldProxy('https://api.example.org')).to.be.false
    })

    it('matches a leading-dot no_proxy entry with a port only against that port of subdomains', () => {
      process.env.no_proxy = '.example.com:6443'
      expect(shouldProxy('https://api.example.com:6443')).to.be.false
      expect(shouldProxy('https://example.com:6443')).to.be.true
      expect(shouldProxy('https://api.example.com:8443')).to.be.true
    })

    it('does not match mid-label suffixes', () => {
      process.env.no_proxy = 'example.com'
      expect(shouldProxy('https://api.notexample.com')).to.be.true
    })

    it('matches * as everything', () => {
      process.env.no_proxy = '*'
      expect(shouldProxy('https://api.example.com:6443')).to.be.false
    })

    it('matches host:port entries against the url host and port', () => {
      process.env.no_proxy = 'example.com:6443'
      expect(shouldProxy('https://api.example.com:6443')).to.be.false
      expect(shouldProxy('https://api.example.com:8443')).to.be.true
    })

    it('matches host:port entries against default ports', () => {
      process.env.no_proxy = 'example.com:443'
      expect(shouldProxy('https://example.com')).to.be.false
      expect(shouldProxy('https://example.com:8443')).to.be.true
    })

    it('matches host:80 entries against http urls without an explicit port', () => {
      process.env.no_proxy = 'example.com:80'
      expect(shouldProxy('http://example.com')).to.be.false
      expect(shouldProxy('http://example.com:8080')).to.be.true
    })

    it('matches IPv4 CIDR ranges', () => {
      process.env.no_proxy = '10.0.0.0/8,192.168.1.0/24'
      expect(shouldProxy('https://10.1.2.3:6443')).to.be.false
      expect(shouldProxy('https://192.168.1.20:6443')).to.be.false
      expect(shouldProxy('https://192.168.2.20:6443')).to.be.true
      expect(shouldProxy('https://api.example.com:6443')).to.be.true
    })

    it('matches IPv6 CIDR ranges and addresses', () => {
      process.env.no_proxy = 'fd00::/8,2001:db8::1,[2001:db8::2]:6443'
      expect(shouldProxy('https://[fd12::1]:6443')).to.be.false
      expect(shouldProxy('https://[2001:db8::1]:6443')).to.be.false
      expect(shouldProxy('https://[2001:db8::2]:6443')).to.be.false
      expect(shouldProxy('https://[2001:db8::2]:8443')).to.be.true
      expect(shouldProxy('https://[2001:db8::3]:6443')).to.be.true
    })

    it('matches IPv6 entries regardless of how the address is written', () => {
      process.env.no_proxy = '2001:db8:0:0:0:0:0:1,[2001:DB8:0::2]:6443'
      expect(shouldProxy('https://[2001:db8::1]:6443')).to.be.false
      expect(shouldProxy('https://[2001:db8::2]:6443')).to.be.false
      expect(shouldProxy('https://[2001:db8::3]:6443')).to.be.true
    })

    it('matches IP addresses exactly, without suffix matching', () => {
      process.env.no_proxy = '2.3,10.1.2.3'
      expect(shouldProxy('https://10.1.2.3:6443')).to.be.false
      expect(shouldProxy('https://10.1.2.4:6443')).to.be.true
      expect(shouldProxy('https://192.168.2.3:6443')).to.be.true
    })
  })

  describe('applyProxyToKubeConfig', () => {
    function buildKubeConfig(server = 'https://api.example.com:6443', proxyUrl?: string): KubeConfig {
      const kubeConfig = new KubeConfig()
      kubeConfig.loadFromClusterAndUser({ name: 'cluster', server, skipTLSVerify: false, proxyUrl }, { name: 'user' })
      return kubeConfig
    }

    it('sets proxyUrl on the current cluster when a proxy is configured', () => {
      process.env.https_proxy = PROXY
      const kubeConfig = buildKubeConfig()
      applyProxyToKubeConfig(kubeConfig)
      expect(kubeConfig.getCurrentCluster()!.proxyUrl).to.equal(PROXY)
    })

    it('normalizes a proxy setting without a scheme', () => {
      process.env.https_proxy = 'proxy.corp:3128'
      const kubeConfig = buildKubeConfig()
      applyProxyToKubeConfig(kubeConfig)
      expect(kubeConfig.getCurrentCluster()!.proxyUrl).to.equal('http://proxy.corp:3128')
    })

    it('keeps an explicit kubeconfig proxy-url over the environment', () => {
      process.env.https_proxy = PROXY
      const kubeConfig = buildKubeConfig('https://api.example.com:6443', 'socks5://localhost:1080')
      applyProxyToKubeConfig(kubeConfig)
      expect(kubeConfig.getCurrentCluster()!.proxyUrl).to.equal('socks5://localhost:1080')
    })

    it('leaves the current cluster untouched when no proxy is configured', () => {
      const kubeConfig = buildKubeConfig()
      applyProxyToKubeConfig(kubeConfig)
      expect(kubeConfig.getCurrentCluster()!.proxyUrl).to.be.undefined
    })

    it('leaves the current cluster untouched when the server matches no_proxy', () => {
      process.env.https_proxy = PROXY
      process.env.no_proxy = 'api.example.com'
      const kubeConfig = buildKubeConfig()
      applyProxyToKubeConfig(kubeConfig)
      expect(kubeConfig.getCurrentCluster()!.proxyUrl).to.be.undefined
    })

    it('leaves a loopback cluster untouched', () => {
      process.env.https_proxy = PROXY
      const kubeConfig = buildKubeConfig('https://127.0.0.1:6443')
      applyProxyToKubeConfig(kubeConfig)
      expect(kubeConfig.getCurrentCluster()!.proxyUrl).to.be.undefined
    })

    it('throws and leaves the cluster untouched when the proxy setting is invalid', () => {
      process.env.https_proxy = '::::'
      const kubeConfig = buildKubeConfig()
      expect(() => applyProxyToKubeConfig(kubeConfig)).to.throw(/https_proxy/)
      expect(kubeConfig.getCurrentCluster()!.proxyUrl).to.be.undefined
    })

    it('updates only the named cluster', () => {
      process.env.https_proxy = PROXY
      const kubeConfig = new KubeConfig()
      kubeConfig.loadFromOptions({
        clusters: [
          { name: 'current', server: 'https://current.example.com:6443' },
          { name: 'other', server: 'https://other.example.com:6443' },
        ],
        users: [{ name: 'user' }],
        contexts: [{ name: 'ctx', cluster: 'current', user: 'user' }],
        currentContext: 'ctx',
      })

      applyProxyToKubeConfig(kubeConfig, 'other')

      expect(kubeConfig.getCluster('other')!.proxyUrl).to.equal(PROXY)
      expect(kubeConfig.getCluster('current')!.proxyUrl).to.be.undefined
    })

    it('does nothing for an unknown cluster name', () => {
      process.env.https_proxy = PROXY
      const kubeConfig = buildKubeConfig()
      applyProxyToKubeConfig(kubeConfig, 'missing')
      expect(kubeConfig.getCurrentCluster()!.proxyUrl).to.be.undefined
    })
  })
})

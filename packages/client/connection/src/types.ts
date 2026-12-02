/** Connection plugin configuration shared by the Host and Client faces; types only. */
import type { Volatile } from '@deepseek-ai/cordis'
import type { ConnectionRecoveryConfig } from './recovery-config.ts'

/** Browser authentication, request limits, and connection recovery configuration. */
export interface ConnectionConfig {
  /** Browser recovery timing; the browser receives it through its synced Config and reads it once when the plugin activates. */
  recovery?: Volatile<ConnectionRecoveryConfig>
  /**
   * Authorities this deployment serves beyond loopback: exact `host:port`, or
   * port-less `host` matching any port. The fence accepts loopback and the
   * listener's own bind IP independently; other remote authorities require
   * an entry here. A non-canonical or non-bare authority fails plugin load.
   */
  trustedHosts?: string[]
  /**
   * Whether `/api` and the index require the process token or a signed
   * browser-session cookie. Default: true.
   *
   * False serves every request the Host/Origin fence already trusts, so any
   * host that can reach the bind drives this agent with the launching
   * account's permissions. Only a deployment whose network reachability is
   * itself the access control may turn it off.
   */
  requireBrowserAuth?: boolean
  /**
   * Whether to allow cross-site browser requests (`Sec-Fetch-Site: cross-site`
   * and foreign `Origin` headers) once the Host authority check succeeds.
   * Default: false.
   *
   * True permits external links (for example from chat/docs) and cross-site
   * embeds in trusted internal deployments where network reachability is the
   * access boundary.
   */
  allowCrossSite?: boolean
  /** Maximum buffered JSON body for every `/api` request. Default: 300 MiB. */
  maxRequestBodyBytes?: number
}

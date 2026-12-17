import type { BrowserShellProfileRecord } from '@shared/profiles/types'

/**
 * The tab runtime options a profile decides. `partition` is the cookie and
 * storage session every tab of this window opens in; dropping it puts a
 * profile's (or an off-the-record profile's) tabs in the default persistent
 * session without any visible change.
 */
export function contentViewRuntimeProfileOptions(profile: Pick<BrowserShellProfileRecord,
  'id' | 'partition' | 'offTheRecord' | 'allowChromeHistory' | 'allowChromeSettings' | 'allowChromeWebUI'
> | null | undefined) {
  return {
    partition: profile?.partition,
    profileId: profile?.id,
    enabled: Boolean(profile),
    offTheRecord: profile?.offTheRecord === true,
    allowChromeHistory: profile?.allowChromeHistory !== false,
    allowChromeSettings: profile?.allowChromeSettings !== false,
    allowChromeWebUI: profile?.allowChromeWebUI !== false,
  }
}

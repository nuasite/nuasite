/**
 * `NUA_CMS_HOST_ORIGINS` as a list: comma-separated origins, blanks dropped. The editor checks
 * each one (`resolveHostOrigins`), so a value that is not an origin only drops out there.
 */
export function parseHostOriginsEnv(value: string | undefined): string[] | undefined {
	const origins = value?.split(',').map(origin => origin.trim()).filter(origin => origin !== '')
	return origins?.length ? origins : undefined
}

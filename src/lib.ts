import { Endpoints } from '@octokit/types'
import { Octokit } from 'octokit'
import semver, { SemVer } from 'semver'

/**
 * @see https://v2.tauri.app/plugin/updater/#dynamic-update-server
 */
export interface UpdateResponse {
    /**
     * This must be a valid [SemVer](https://semver.org/), with or without a
     * leading `v`, meaning that both `1.0.0` and `v1.0.0` are valid.
     */
    version: string
    /**
     * Notes about the update.
     */
    notes: string
    /**
     * The date must be formatted according to
     * [RFC 3339](https://datatracker.ietf.org/doc/html/rfc3339) if present.
     */
    pub_date?: string
    /**
     * This must be a valid URL to the update bundle.
     */
    url: string
    /**
     * The content of the generated `.sig` file, which may change with each build.
     * A path or URL does not work!
     */
    signature: string
}

export type Platform = 'windows' | 'darwin' | 'linux'

export const bundleExtensionsByPlatform: Record<Platform, string> = {
    windows: '.exe',
    darwin: '.app.tar.gz',
    linux: '.AppImage',
}

export const installerExtensionsByPlatform: Record<Platform, string[]> = {
    windows: [ '.msi', '.exe' ],
    darwin: [ '.dmg', '.app.tar.gz' ],
    linux: [ '.AppImage' ],
}

export interface ProcessedAsset {
    id: number
    name: string
}

export interface ProcessedRelease {
    version: SemVer
    body: string | null
    createdAt: Date
    releaseId: number
    assets: {
        [platform: string]: {
            bundleAsset: ProcessedAsset
            signatureAsset: ProcessedAsset
            installerAsset: ProcessedAsset | null
        }
    }
}

export type Release = Endpoints['GET /repos/{owner}/{repo}/releases']['response']['data'][0]

export function processRelease(release: Release): ProcessedRelease | null {
    if (release.draft) return null
    
    const version = semver.coerce(release.tag_name)
    if (!version) return null

    const assets: ProcessedRelease['assets'] = {}

    for (const platform of ['windows', 'darwin', 'linux'] as const) {
        const bundleAsset = release.assets
            .find((asset) => asset.name.endsWith(bundleExtensionsByPlatform[platform]))
        const signatureAsset = release.assets
            .find((asset) => asset.name.endsWith(bundleExtensionsByPlatform[platform] + '.sig'))
        if (!bundleAsset || !signatureAsset) continue

        let installerAsset: ProcessedAsset | null = null
        for (const installerExtension of installerExtensionsByPlatform[platform]) {
            const installerAssetRaw = release.assets
                .find((asset) => asset.name.endsWith(installerExtension))
            if (installerAssetRaw) {
                installerAsset = { id: installerAssetRaw.id, name: installerAssetRaw.name }
                break
            }
        }

        assets[platform] = {
            bundleAsset: { id: bundleAsset.id, name: bundleAsset.name },
            signatureAsset: { id: signatureAsset.id, name: signatureAsset.name },
            installerAsset,
        }
    }

    return {
        version,
        releaseId: release.id,
        body: release.body || null,
        createdAt: new Date(release.created_at),
        assets,
    }
}

export interface DownloadReleaseAssetOptions {
    octokit: Octokit
    owner: string
    repo: string
    assetId: number
}

export async function downloadReleaseAsset(options: DownloadReleaseAssetOptions): Promise<ReadableStream> {
    const installerRes = await options.octokit.rest.repos.getReleaseAsset({
        owner: options.owner,
        repo: options.repo,
        asset_id: options.assetId,
        request: {
            parseSuccessResponseBody: false,
        },
        headers: {
            accept: 'application/octet-stream',
        }
    })
    return installerRes.data as unknown as ReadableStream
}
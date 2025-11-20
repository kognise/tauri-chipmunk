import { Endpoints, GetResponseDataTypeFromEndpointMethod } from '@octokit/types'
import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'
import { Octokit } from 'octokit'
import semver, { SemVer } from 'semver'
import { downloadReleaseAsset, ProcessedRelease, processRelease, UpdateResponse } from './lib'

const app = new Hono<{ Bindings: CloudflareBindings }>()

app.get('/', async (c) => {
    const octokit = new Octokit({ auth: c.env.GITHUB_TOKEN })
    const rawReleases = await octokit.rest.repos.listReleases({
        owner: c.env.REPO_OWNER,
        repo: c.env.REPO_NAME,
    })

    const releasesByPlatform: Record<string, ProcessedRelease[]> = {}
    for (const rawRelease of rawReleases.data) {
        const release = processRelease(rawRelease)
        if (!release) continue
        for (const [ platform, asset ] of Object.entries(release.assets)) {
            if (!asset || !asset.installerAsset) continue
            releasesByPlatform[platform] ??= []
            releasesByPlatform[platform].push(release)
        }
    }

    return c.html(`
        <!doctype html>
        <html lang='en'>
            <head>
                <meta charset='utf-8'>
                <meta name='viewport' content='width=device-width, initial-scale=1'>
                <title>chipmunk</title>
                <style>
                    html {
                        color-scheme: dark;
                        background: #000000;
                        color: #ffffff;
                        font-family: monospace;
                        font-size: 1.5em;
                    }

                    body {
                        margin: 0;
                        display: flex;
                        flex-direction: column;
                        gap: 20px;
                        padding: 20px;
                        box-sizing: border-box;
                        height: 100dvh;
                        justify-content: center;
                        align-items: center;
                    }

                    h1, .releases {
                        width: 100%;
                        max-width: 400px;
                    }

                    h1 {
                        margin: 0;
                        font-size: 1.25em;
                    }

                    .releases {
                        display: flex;
                        flex-direction: column;
                        gap: 10px;

                        .release {
                            display: flex;
                            gap: 10px;

                            h2 {
                                margin: 0;
                                flex: 1;
                                font-size: 1em;
                            }

                            a {
                                color: oklch(0.6147 0.2195 252.47);
                                text-decoration: none;

                                &:hover {
                                    text-decoration: underline;
                                }
                            }
                        }
                    }
                </style>
            </head>
            <body>
                <h1>latest release</h1>
                <div class='releases'>
                    ${Object.entries(releasesByPlatform).map(([ platform, releases ]) => {
                        const latest = releases.toSorted((a, b) => b.version.compare(a.version))[0]
                        return `
                            <div class='release'>
                                <h2>${platform === 'darwin' ? 'macos' : platform}</h2>
                                <a href='/installer/${encodeURIComponent(platform)}/${encodeURIComponent(latest.releaseId)}'>
                                    download v${latest.version.format()}
                                </a>
                            </div>
                        `
                    }).join('\n')}
                </div>
            </body>
        </html>
    `)
})

app.get('/update/:target/:currentVersion?', async (c) => {
    const platform = c.req.param('target')

    let currentVersion: SemVer | null
    if (c.req.param('currentVersion')) {
        currentVersion = semver.coerce(c.req.param('currentVersion'))
        if (!currentVersion) throw new HTTPException(400, { message: 'Invalid current version.' })
    } else {
        currentVersion = null
    }

    const octokit = new Octokit({ auth: c.env.GITHUB_TOKEN })
    const rawReleases = await octokit.rest.repos.listReleases({
        owner: c.env.REPO_OWNER,
        repo: c.env.REPO_NAME,
    })

    const releases = (
        rawReleases.data
            .map(processRelease)
            .filter((release) => release !== null
                && release.assets[platform]
                && (!currentVersion || release.version.compare(currentVersion) === 1))
    ) satisfies (ProcessedRelease | null)[] as ProcessedRelease[]

    if (releases.length === 0) {
        if (currentVersion) {
            return new Response(null, { status: 204 })
        } else {
            throw new HTTPException(404, { message: 'No releases found for this platform.' })
        }
    }

    // Sort by descending version
    releases.sort((a, b) => b.version.compare(a.version))

    const latest = releases[0]

    const signatureStream = await downloadReleaseAsset({
        octokit,
        owner: c.env.REPO_OWNER,
        repo: c.env.REPO_NAME,
        assetId: latest.assets[platform].signatureAsset.id,
    })
    const signature = await new Response(signatureStream).text()

    const url = new URL(c.req.url)
    const response: UpdateResponse = {
        version: latest.version.format(),
        notes: (currentVersion ? releases : [latest])
            .filter((release) => release.body)
            .flatMap((release) => [ `# Version ${release.version.format()}`, '', release.body, '' ])
            .join('\n')
            .replaceAll('\r', ''),
        url: `${url.origin}/bundle/${encodeURIComponent(platform)}/${encodeURIComponent(latest.releaseId)}`,
        signature,
    }

    return c.json(response)
})

app.get('/installer/:platform/:releaseId', async (c) => {
    const platform = c.req.param('platform')
    const releaseId = parseInt(c.req.param('releaseId'), 10)
    if (!Number.isFinite(releaseId)) {
        throw new HTTPException(400, { message: 'Invalid release ID.' })
    }

    const octokit = new Octokit({ auth: c.env.GITHUB_TOKEN })
    const rawRelease = await octokit.rest.repos.getRelease({
        owner: c.env.REPO_OWNER,
        repo: c.env.REPO_NAME,
        release_id: releaseId,
    })
    const release = processRelease(rawRelease.data)

    const installerAsset = release?.assets[platform]?.installerAsset
    if (!installerAsset) {
        throw new HTTPException(404, { message: 'This release does not contain an installer for this platform.' })
    }

    const installerStream = await downloadReleaseAsset({
        octokit,
        owner: c.env.REPO_OWNER,
        repo: c.env.REPO_NAME,
        assetId: installerAsset.id,
    })
    return new Response(installerStream, {
        headers: {
            'Content-Disposition': `attachment; filename="${installerAsset.name}"`,
        },
    })
})

app.get('/bundle/:platform/:releaseId', async (c) => {
    const platform = c.req.param('platform')
    const releaseId = parseInt(c.req.param('releaseId'), 10)
    if (!Number.isFinite(releaseId)) {
        throw new HTTPException(400, { message: 'Invalid release ID.' })
    }

    const octokit = new Octokit({ auth: c.env.GITHUB_TOKEN })
    const rawRelease = await octokit.rest.repos.getRelease({
        owner: c.env.REPO_OWNER,
        repo: c.env.REPO_NAME,
        release_id: releaseId,
    })
    const release = processRelease(rawRelease.data)

    const bundleAsset = release?.assets[platform]?.bundleAsset
    if (!bundleAsset) {
        throw new HTTPException(404, { message: 'This release does not contain an update bundle for this platform.' })
    }

    const bundleStream = await downloadReleaseAsset({
        octokit,
        owner: c.env.REPO_OWNER,
        repo: c.env.REPO_NAME,
        assetId: bundleAsset.id,
    })
    return new Response(bundleStream, {
        headers: {
            'Content-Disposition': `attachment; filename="${bundleAsset.name}"`,
        },
    })
})

export default app

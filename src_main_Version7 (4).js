// Playwright-based YouTube comments "problem" scraper starter
import crypto from 'crypto';
import { Actor } from 'apify';
import { PlaywrightCrawler, Dataset, RequestList } from 'crawlee';

await Actor.init();

const input = (await Actor.getInput()) ?? {};
const {
    startUrls = ['https://www.youtube.com/watch?v=dQw4w9WgXcQ'],
    maxRequestsPerCrawl = 100,
    scrollIterations = 10,
    dedupe = true,
    problemThreshold = 0.5,
    authMethod = 'none',
    cookieString = '',
    username = '',
    password = '',
} = input;

// Proxy configuration
const proxyConfiguration = await Actor.createProxyConfiguration();

// Prepare RequestList
const requestList = await RequestList.open('start-urls', startUrls);

// Key-value store for dedupe
const kvStore = await Actor.openKeyValueStore();
let seenHashes = (await kvStore.getValue('seenCommentHashes')) || [];
const seenSet = new Set(seenHashes);

// Simple keyword list for "problem" detection. Extend this or replace with ML/NLP.
const PROBLEM_KEYWORDS = [
    "can't",
    "cant",
    "doesn't",
    "doesnt",
    "won't",
    "wont",
    "problem",
    "issue",
    "bug",
    "error",
    "fail",
    "failed",
    "crash",
    "slow",
    "lag",
    "broken",
    "refund",
    "overpriced",
    "can't afford",
    "can't find",
    "doesn't work",
    "does not work",
    "need help",
    "support",
    "hate",
    "frustrat",
    "annoy",
    "confusing",
    "misleading"
];

function computeProblemScore(text) {
    if (!text) return 0;
    const lower = text.toLowerCase();
    let matches = 0;
    for (const kw of PROBLEM_KEYWORDS) {
        if (lower.includes(kw)) matches += 1;
    }
    // Normalize by number of keywords; simple heuristic
    return Math.min(1, matches / Math.max(1, PROBLEM_KEYWORDS.length / 4));
}

// Helper to hash comment for dedupe
function commentHash(author, text) {
    return crypto.createHash('sha256').update(`${author}||${text}`).digest('hex');
}

const crawler = new PlaywrightCrawler({
    requestList,
    proxyConfiguration,
    maxRequestsPerCrawl,
    launchContext: {
        launchOptions: { headless: true },
    },
    async preNavigationHooks({ page, request, log }) {
        // Optional cookie-based auth injection
        if (authMethod === 'cookie' && cookieString) {
            log.info('Adding cookies to context for youtube.com');
            try {
                const cookies = cookieString.split(';').map((c) => {
                    const [name, ...v] = c.trim().split('=');
                    return { name, value: v.join('='), domain: '.youtube.com', path: '/' };
                });
                await page.context().addCookies(cookies);
            } catch (e) {
                log.warning('Failed to parse/apply cookie string', { error: e.message });
            }
        } else if (authMethod === 'credentials' && username && password) {
            // Credentials login flow is not implemented in this starter.
            log.warning('authMethod=credentials selected but login flow is not implemented by default.');
        }
    },
    async requestHandler({ page, request, enqueueLinks, log }) {
        log.info('Visiting video', { url: request.url });

        // Wait for comments section to be present
        await page.waitForSelector('#comments', { timeout: 10000 }).catch(() => null);

        // Scroll main content to load comments and more replies
        for (let i = 0; i < scrollIterations; i++) {
            await page.evaluate(() => {
                window.scrollBy(0, window.innerHeight);
            });
            await page.waitForTimeout(700 + Math.random() * 800);
        }

        // Enqueue potential related pages (not required; optional)
        // await enqueueLinks({ selector: 'a#video-title' });

        // Extract comments. YouTube renders comment threads in ytd-comment-thread-renderer.
        const comments = await page.$$eval('ytd-comment-thread-renderer', (nodes) =>
            nodes.map((node) => {
                const authorEl = node.querySelector('#author-text') || node.querySelector('#author');
                const author = authorEl ? authorEl.textContent.trim() : null;
                const contentEl = node.querySelector('#content-text');
                const comment = contentEl ? contentEl.textContent.trim() : null;
                const timeEl = node.querySelector('a[href*="/watch"]') || node.querySelector('yt-formatted-string.published-time-text > a');
                const publishedAgo = timeEl ? timeEl.textContent.trim() : null;
                const likeEl = node.querySelector('#vote-count-middle');
                const likeText = likeEl ? likeEl.textContent.trim() : null;
                return { author, comment, publishedAgo, likeText };
            })
        ).catch(() => []);

        log.info('Extracted comment count', { count: comments.length });

        for (const c of comments) {
            const { author, comment, publishedAgo, likeText } = c;
            if (!comment) continue;

            const score = computeProblemScore(comment);
            const hash = commentHash(author || '', comment);

            if (dedupe && seenSet.has(hash)) {
                log.debug('Skipping seen comment', { hash });
                continue;
            }

            // Only store comments above threshold
            if (score >= problemThreshold) {
                const item = {
                    videoUrl: request.url,
                    author,
                    comment,
                    publishedAgo,
                    likeText,
                    problemScore: score,
                    matchedAt: new Date().toISOString()
                };

                await Dataset.pushData(item);
                log.info('Pushed problem comment', { score, author });

                if (dedupe) {
                    seenSet.add(hash);
                    // Persist incrementally (simple approach)
                    try {
                        await kvStore.setValue('seenCommentHashes', Array.from(seenSet));
                    } catch (e) {
                        log.warning('Failed to persist seen hashes', { error: e.message });
                    }
                }
            } else {
                log.debug('Comment below threshold', { score, author });
            }
        }
    },
    failedRequestHandler: async ({ request, log }) => {
        log.error('Request failed', { url: request.url });
    },
});

await crawler.run();

// Persist seen IDs at exit
if (seenSet.size) {
    await kvStore.setValue('seenCommentHashes', Array.from(seenSet));
}

await Actor.exit();
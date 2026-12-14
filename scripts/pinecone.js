require('dotenv').config();
const { EMBEDDING_DIM } = require('./embedder');

const PINECONE_API_KEY = process.env.PINECONE_API_KEY;
const PINECONE_INDEX = process.env.PINECONE_INDEX || 'portfolio-knowledge';
const PINECONE_NAMESPACE = process.env.PINECONE_NAMESPACE || 'default';
const PINECONE_CLOUD = process.env.PINECONE_CLOUD || 'aws';
const PINECONE_REGION = process.env.PINECONE_REGION || 'us-east-1';
const PINECONE_API_VERSION = '2025-01';

let cachedHost = process.env.PINECONE_HOST || null;

function getHeaders() {
    if (!PINECONE_API_KEY) {
        throw new Error('PINECONE_API_KEY is not set in environment variables.');
    }
    return {
        'Api-Key': PINECONE_API_KEY,
        'Content-Type': 'application/json',
        'X-Pinecone-API-Version': PINECONE_API_VERSION
    };
}

/**
 * Resolves and caches the Pinecone index host URL.
 */
async function getIndexHost() {
    if (cachedHost) {
        return cachedHost.replace(/^https?:\/\//, '');
    }

    const res = await fetch(`https://api.pinecone.io/indexes/${encodeURIComponent(PINECONE_INDEX)}`, {
        method: 'GET',
        headers: getHeaders()
    });

    if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Failed to describe Pinecone index "${PINECONE_INDEX}" (${res.status}): ${errText}`);
    }

    const info = await res.json();
    if (!info.host) {
        throw new Error(`Pinecone index "${PINECONE_INDEX}" did not return a host.`);
    }

    cachedHost = info.host;
    return cachedHost;
}

/**
 * Ensures the Pinecone serverless index exists with the configured dimension and is ready.
 */
async function ensureCollection() {
    try {
        console.log(`Checking Pinecone index: "${PINECONE_INDEX}"...`);
        const checkRes = await fetch(`https://api.pinecone.io/indexes/${encodeURIComponent(PINECONE_INDEX)}`, {
            method: 'GET',
            headers: getHeaders()
        });

        let info = null;
        if (checkRes.status === 404) {
            console.log(`Index "${PINECONE_INDEX}" does not exist. Creating serverless index (${EMBEDDING_DIM}-dim, cosine)...`);
            const createRes = await fetch('https://api.pinecone.io/indexes', {
                method: 'POST',
                headers: getHeaders(),
                body: JSON.stringify({
                    name: PINECONE_INDEX,
                    dimension: EMBEDDING_DIM,
                    metric: 'cosine',
                    spec: {
                        serverless: {
                            cloud: PINECONE_CLOUD,
                            region: PINECONE_REGION
                        }
                    }
                })
            });

            if (!createRes.ok) {
                const errText = await createRes.text();
                throw new Error(`Failed to create Pinecone index (${createRes.status}): ${errText}`);
            }

            info = await createRes.json();
            console.log(`Index "${PINECONE_INDEX}" created. Waiting for it to become ready...`);
        } else if (!checkRes.ok) {
            const errText = await checkRes.text();
            throw new Error(`Pinecone index check failed (${checkRes.status}): ${errText}`);
        } else {
            info = await checkRes.json();
            if (info.dimension && info.dimension !== EMBEDDING_DIM) {
                throw new Error(`Pinecone index "${PINECONE_INDEX}" has dimension ${info.dimension}, expected ${EMBEDDING_DIM}.`);
            }
        }

        // Wait until index status.ready is true
        for (let attempt = 0; attempt < 30; attempt++) {
            if (info?.status?.ready && info?.host) {
                cachedHost = info.host;
                console.log(`Pinecone index "${PINECONE_INDEX}" ready (host: ${cachedHost}).`);
                return cachedHost;
            }
            await new Promise(resolve => setTimeout(resolve, 2000));
            const pollRes = await fetch(`https://api.pinecone.io/indexes/${encodeURIComponent(PINECONE_INDEX)}`, {
                method: 'GET',
                headers: getHeaders()
            });
            if (pollRes.ok) {
                info = await pollRes.json();
            }
        }

        throw new Error(`Timed out waiting for Pinecone index "${PINECONE_INDEX}" to become ready.`);
    } catch (error) {
        console.warn(`[PINECONE OFFLINE] Failed to ensure Pinecone index: ${error.message}`);
        throw error;
    }
}

/**
 * Upserts an array of points ({ id, vector, payload }) into the Pinecone index.
 */
async function upsertPoints(points) {
    try {
        const host = await getIndexHost();
        const vectors = points.map(p => ({
            id: String(p.id),
            values: p.vector,
            metadata: p.payload || {}
        }));

        console.log(`Upserting ${vectors.length} vectors to Pinecone index "${PINECONE_INDEX}"...`);
        // Batch in chunks of 100 per Pinecone recommendation
        for (let i = 0; i < vectors.length; i += 100) {
            const batch = vectors.slice(i, i + 100);
            const res = await fetch(`https://${host}/vectors/upsert`, {
                method: 'POST',
                headers: getHeaders(),
                body: JSON.stringify({
                    vectors: batch,
                    namespace: PINECONE_NAMESPACE
                })
            });

            if (!res.ok) {
                const errText = await res.text();
                throw new Error(`Pinecone upsert failed (${res.status}): ${errText}`);
            }
        }
        console.log('Vectors upserted to Pinecone successfully.');
    } catch (error) {
        console.error('[PINECONE ERROR DETAILED]', error.message);
        throw error;
    }
}

/**
 * Searches Pinecone for similar vectors and returns Qdrant-compatible { score, payload } objects.
 */
async function searchVector(vector, limit = 5) {
    try {
        const host = await getIndexHost();
        const res = await fetch(`https://${host}/query`, {
            method: 'POST',
            headers: getHeaders(),
            body: JSON.stringify({
                vector,
                topK: limit,
                includeMetadata: true,
                namespace: PINECONE_NAMESPACE
            })
        });

        if (!res.ok) {
            const errText = await res.text();
            throw new Error(`Pinecone query failed (${res.status}): ${errText}`);
        }

        const data = await res.json();
        const matches = Array.isArray(data.matches) ? data.matches : [];
        return matches
            .filter(m => typeof m.score === 'number' && m.score >= 0.3)
            .map(m => ({
                score: m.score,
                payload: m.metadata || {}
            }));
    } catch (error) {
        console.warn(`[PINECONE OFFLINE] Error searching vector in Pinecone: ${error.message}. Returning empty results.`);
        return [];
    }
}

/**
 * Deletes all vectors matching a specific source filename from Pinecone.
 */
async function deletePointsBySource(fileName) {
    try {
        const host = await getIndexHost();
        console.log(`Deleting vectors for source "${fileName}" from Pinecone...`);
        const res = await fetch(`https://${host}/vectors/delete`, {
            method: 'POST',
            headers: getHeaders(),
            body: JSON.stringify({
                filter: { source: { $eq: fileName } },
                namespace: PINECONE_NAMESPACE
            })
        });

        // 404 happens if namespace doesn't exist yet on a fresh index
        if (!res.ok && res.status !== 404) {
            const errText = await res.text();
            throw new Error(`Pinecone delete failed (${res.status}): ${errText}`);
        }
        console.log(`Vectors for source "${fileName}" cleared from Pinecone.`);
    } catch (error) {
        console.warn(`[PINECONE WARNING] Could not delete vectors for "${fileName}": ${error.message}`);
    }
}

/**
 * Fetches index statistics (total vector count, dimension, namespaces).
 */
async function getIndexStats() {
    const host = await getIndexHost();
    const res = await fetch(`https://${host}/describe_index_stats`, {
        method: 'POST',
        headers: getHeaders(),
        body: JSON.stringify({})
    });
    if (!res.ok) {
        throw new Error(`Pinecone stats failed (${res.status}): ${await res.text()}`);
    }
    return res.json();
}

module.exports = {
    ensureCollection,
    ensureIndex: ensureCollection,
    upsertPoints,
    searchVector,
    deletePointsBySource,
    getIndexStats
};

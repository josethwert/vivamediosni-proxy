const express = require('express');
const http = require('http');
const https = require('https');
const cors = require('cors');

const app = express();
app.use(cors());

const DOMINIOS_PERMITIDOS = ['cdn.vivamediosni.com', 'vivamediosni.com'];

function esUrlPermitida(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return false;
        }
        return DOMINIOS_PERMITIDOS.some(
            (dom) => parsed.hostname === dom || parsed.hostname.endsWith('.' + dom)
        );
    } catch (e) {
        return false;
    }
}

function construirUrlProxy(req, targetUrl) {
    const proto = req.get('x-forwarded-proto') || req.protocol || 'https';
    const host = req.get('host');
    return `${proto}://${host}/api/stream?url=${encodeURIComponent(targetUrl)}`;
}

// Health check para Render
app.get('/', (req, res) => {
    res.status(200).json({ status: 'OK', servicio: 'vivamediosni-stream-proxy' });
});

// Endpoint exclusivo de proxy de video con cabeceras de Viva
app.get('/api/stream', (req, res) => {
    const targetUrl = req.query.url;
    if (!targetUrl) {
        return res.status(400).send('Falta el parámetro url');
    }

    if (!esUrlPermitida(targetUrl)) {
        return res.status(403).send('Dominio no permitido en este proxy');
    }

    const client = targetUrl.startsWith('https://') ? https : http;
    const options = {
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
            'Referer': 'https://www.vivamediosni.com/',
            'Origin': 'https://www.vivamediosni.com'
        }
    };

    const proxyReq = client.get(targetUrl, options, (proxyRes) => {
        if (proxyRes.statusCode >= 400) {
            res.status(proxyRes.statusCode).send(`Error origen: ${proxyRes.statusCode}`);
            proxyRes.resume();
            return;
        }

        const contentType = proxyRes.headers['content-type'] || '';
        const esManifiesto =
            targetUrl.toLowerCase().includes('.m3u8') ||
            contentType.includes('mpegurl') ||
            contentType.includes('application/vnd.apple.mpegurl');

        if (esManifiesto) {
            let body = '';
            proxyRes.setEncoding('utf8');
            proxyRes.on('data', (chunk) => {
                body += chunk;
            });
            proxyRes.on('end', () => {
                const baseUrl = targetUrl.substring(0, targetUrl.lastIndexOf('/') + 1);
                const lineas = body.split(/\r?\n/);

                const reescritas = lineas.map((linea) => {
                    const limpia = linea.trim();
                    if (!limpia || limpia.startsWith('#')) {
                        return linea;
                    }
                    const absoluta = limpia.startsWith('http')
                        ? limpia
                        : new URL(limpia, baseUrl).href;
                    return construirUrlProxy(req, absoluta);
                });

                res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
                res.setHeader('Cache-Control', 'no-store');
                res.send(reescritas.join('\n'));
            });
        } else {
            res.status(proxyRes.statusCode || 200);
            if (contentType) {
                res.setHeader('Content-Type', contentType);
            }
            if (proxyRes.headers['cache-control']) {
                res.setHeader('Cache-Control', proxyRes.headers['cache-control']);
            }
            proxyRes.pipe(res);
        }
    });

    proxyReq.setTimeout(15000, () => {
        proxyReq.destroy();
        if (!res.headersSent) {
            res.status(504).send('Tiempo de espera agotado con el origen');
        }
    });

    proxyReq.on('error', (err) => {
        if (!res.headersSent) {
            res.status(502).send('Error al conectar con el origen: ' + err.message);
        }
    });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`Proxy Viva escuchando en el puerto ${PORT}`);
});

app.get('/viva.m3u', (req, res) => {
    const proto = req.get('x-forwarded-proto') || req.protocol || 'https';
    const host = req.get('host');
    const streamOriginal = 'https://cdn.vivamediosni.com/viva/main_stream.m3u8';
    const urlProxy = `${proto}://${host}/api/stream?url=${encodeURIComponent(streamOriginal)}`;

    const contenidoM3U = [
        '#EXTM3U',
        '#EXTINF:-1 tvg-id="Canal13.ni" tvg-name="Viva Nicaragua" group-title="Nacionales",Canal 13 - Viva Nicaragua',
        urlProxy
    ].join('\n');

    res.setHeader('Content-Type', 'audio/x-mpegurl; charset=utf-8');
    res.setHeader('Content-Disposition', 'inline; filename="viva.m3u"');
    res.send(contenidoM3U);
});

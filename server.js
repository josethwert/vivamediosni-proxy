
const express = require('express');
const http = require('http');
const https = require('https');
const cors = require('cors');

const app = express();
app.use(cors());

// ========================================
// CONFIGURACION
// ========================================

const DOMINIOS_PERMITIDOS = [
    'cdn.vivamediosni.com',
    'vivamediosni.com'
];

const PORT = process.env.PORT || 3000;

// ========================================
// VALIDAR URL
// ========================================

function esUrlPermitida(rawUrl) {
    try {
        const parsed = new URL(rawUrl);

        if (!['http:', 'https:'].includes(parsed.protocol)) {
            return false;
        }

        return DOMINIOS_PERMITIDOS.some(dom =>
            parsed.hostname === dom ||
            parsed.hostname.endsWith('.' + dom)
        );

    } catch (e) {
        return false;
    }
}

// ========================================
// CONSTRUIR URL DEL PROXY
// ========================================

function construirUrlProxy(req, targetUrl) {
    const proto = req.get('x-forwarded-proto') || req.protocol;
    const host = req.get('host');

    return `${proto}://${host}/api/stream?url=${encodeURIComponent(targetUrl)}`;
}

// ========================================
// RUTA PRINCIPAL
// ========================================

app.get('/', (req, res) => {
    res.status(200).json({
        status: 'OK',
        servicio: 'vivamediosni-stream-proxy'
    });
});

// ========================================
// PROXY DE VIDEO Y MANIFIESTOS
// ========================================

app.get('/api/stream', (req, res) => {

    const targetUrl = req.query.url;

    if (!targetUrl) {
        return res.status(400).send('Falta el parámetro url');
    }

    if (!esUrlPermitida(targetUrl)) {
        console.error('[PROXY] Dominio no permitido');
        return res.status(403).send('Dominio no permitido');
    }

    const parsed = new URL(targetUrl);
    const client = parsed.protocol === 'https:' ? https : http;

    const inicio = Date.now();

    const esManifiesto = /\.m3u8($|\?)/i.test(parsed.pathname);
    const tipo = esManifiesto ? 'M3U8' : 'SEGMENTO';
    const recurso = parsed.pathname.split('/').pop();

    let bytesRecibidos = 0;

    console.log(
        `[INICIO] ${tipo} | ${recurso} | ${new Date().toISOString()}`
    );

    const options = {
        headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/159.0.0.0 Safari/537.36',
            'Referer': 'https://www.vivamediosni.com/',
            'Origin': 'https://www.vivamediosni.com',
            'Accept': '*/*',
            ...(req.headers.range
                ? { 'Range': req.headers.range }
                : {})
        }
    };

    const proxyReq = client.get(targetUrl, options, proxyRes => {

        const estadoOrigen = proxyRes.statusCode || 502;
        const contentType = proxyRes.headers['content-type'] || '';

        console.log(
            `[ORIGEN] ${tipo} | ${recurso} | HTTP ${estadoOrigen} | ${Date.now() - inicio} ms`
        );

        // --------------------------------
        // ERRORES HTTP DEL ORIGEN
        // --------------------------------

        if (estadoOrigen >= 400) {

            console.error(
                `[ERROR HTTP] ${tipo} | ${recurso} | HTTP ${estadoOrigen}`
            );

            proxyRes.resume();

            return res.status(estadoOrigen).send(
                `Error del origen: ${estadoOrigen}`
            );
        }

        const esLista =
            esManifiesto || /mpegurl/i.test(contentType);

        // =================================
        // PROCESAMIENTO M3U8
        // =================================

        if (esLista) {

            let body = '';

            proxyRes.setEncoding('utf8');

            proxyRes.on('data', chunk => {
                body += chunk;
            });

            proxyRes.on('end', () => {

                if (res.destroyed) return;

                const baseUrl = new URL('.', targetUrl);

                const lineas = body.split(/\r?\n/);

                const reescritas = lineas.map(linea => {

                    const limpia = linea.trim();

                    if (!limpia || limpia.startsWith('#')) {
                        return linea;
                    }

                    const absoluta = new URL(limpia, baseUrl).href;

                    return construirUrlProxy(req, absoluta);
                });

                res.status(200);

                res.setHeader(
                    'Content-Type',
                    'application/vnd.apple.mpegurl'
                );

                res.setHeader('Cache-Control', 'no-store');

                res.send(reescritas.join('\n'));

                console.log(
                    `[M3U8 OK] ${recurso} | ${body.length} caracteres | ${Date.now() - inicio} ms`
                );
            });

            proxyRes.on('aborted', () => {
                console.error(
                    `[M3U8 INTERRUMPIDO] ${recurso}`
                );
            });

            proxyRes.on('error', err => {

                console.error(
                    `[ERROR LEYENDO M3U8] ${recurso} | ${err.message}`
                );

                if (!res.headersSent) {
                    res.status(502).end();
                }
            });

        }

        // =================================
        // PROCESAMIENTO DE SEGMENTOS TS
        // =================================

        else {

            res.status(estadoOrigen);

            const headers = [
                'content-type',
                'content-length',
                'content-range',
                'accept-ranges',
                'cache-control',
                'last-modified'
            ];

            headers.forEach(name => {

                if (proxyRes.headers[name]) {
                    res.setHeader(name, proxyRes.headers[name]);
                }

            });

            proxyRes.on('data', chunk => {
                bytesRecibidos += chunk.length;
            });

            proxyRes.on('end', () => {

                console.log(
                    `[SEGMENTO OK] ${recurso} | ${bytesRecibidos} bytes | ${Date.now() - inicio} ms`
                );

            });

            proxyRes.on('aborted', () => {

                console.error(
                    `[SEGMENTO INTERRUMPIDO] ${recurso} | ${bytesRecibidos} bytes recibidos`
                );

            });

            proxyRes.on('error', err => {

                console.error(
                    `[ERROR SEGMENTO] ${recurso} | ${err.message}`
                );

                if (!res.destroyed) {
                    res.destroy(err);
                }

            });

            proxyRes.pipe(res);
        }

    });

    // =================================
    // TIMEOUT
    // =================================

    proxyReq.setTimeout(60000, () => {

        console.error(
            `[TIMEOUT ORIGEN] ${tipo} | ${recurso} | 60 segundos sin actividad`
        );

        proxyReq.destroy(new Error('Timeout del origen'));

        if (!res.headersSent) {
            res.status(504).send('Tiempo de espera agotado');
        }

    });

    // =================================
    // ERRORES DE CONEXION
    // =================================

    proxyReq.on('error', err => {

        console.error(
            `[ERROR CONEXION] ${tipo} | ${recurso} | ${err.message}`
        );

        if (!res.headersSent && !res.destroyed) {
            res.status(502).send('Error al conectar con el origen');
        }

    });

    // =================================
    // DESCONECTAR SOLICITUDES CANCELADAS
    // =================================

    req.on('aborted', () => {

        console.warn(
            `[CLIENTE ABORTÓ] ${tipo} | ${recurso}`
        );

        proxyReq.destroy();

    });

    res.on('close', () => {

        if (!res.writableEnded) {

            console.warn(
                `[CLIENTE DESCONECTADO] ${tipo} | ${recurso} | ${bytesRecibidos} bytes`
            );

            proxyReq.destroy();
        }

    });

});

// ========================================
// LISTA M3U
// ========================================

app.get('/viva.m3u', (req, res) => {

    const streamOriginal =
        'https://cdn.vivamediosni.com/viva_270p/main_stream.m3u8';

    const urlProxy = construirUrlProxy(req, streamOriginal);

    const contenidoM3U = [
        '#EXTM3U',
        '#EXTINF:-1 tvg-id="Canal13.ni" tvg-name="Viva Nicaragua" group-title="Nacionales",Canal 13 - Viva Nicaragua',
        urlProxy
    ].join('\n');

    res.setHeader(
        'Content-Type',
        'audio/x-mpegurl; charset=utf-8'
    );

    res.setHeader(
        'Content-Disposition',
        'inline; filename="viva.m3u"'
    );

    res.send(contenidoM3U);

});

// ========================================
// INICIAR SERVIDOR
// ========================================

app.listen(PORT, () => {

    console.log('====================================');
    console.log(' PROXY VIVA NICARAGUA INICIADO');
    console.log(` Puerto: ${PORT}`);
    console.log(' Diagnostico de solicitudes activado');
    console.log('====================================');

});

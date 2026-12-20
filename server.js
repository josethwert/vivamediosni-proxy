
app.get('/api/stream', (req, res) => {
    const targetUrl = req.query.url;

    if (!targetUrl) {
        return res.status(400).send('Falta el parámetro url');
    }

    if (!esUrlPermitida(targetUrl)) {
        return res.status(403).send('Dominio no permitido');
    }

    const parsed = new URL(targetUrl);
    const client = parsed.protocol === 'https:' ? https : http;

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

    const proxyReq = client.get(targetUrl, options, (proxyRes) => {
        const status = proxyRes.statusCode || 502;
        const contentType = proxyRes.headers['content-type'] || '';

        if (status >= 400) {
            res.status(status).send(`Error del origen: ${status}`);
            proxyRes.resume();
            return;
        }

        const esManifiesto =
            /\.m3u8($|\?)/i.test(targetUrl) ||
            /mpegurl/i.test(contentType);

        if (esManifiesto) {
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
            });

            proxyRes.on('error', err => {
                console.error('Error leyendo manifiesto:', err.message);
                if (!res.headersSent) res.status(502).end();
            });

        } else {
            res.status(status);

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

            proxyRes.on('error', err => {
                console.error('Error en segmento:', err.message);
                if (!res.destroyed) res.destroy(err);
            });

            proxyRes.pipe(res);
        }
    });

    proxyReq.setTimeout(60000, () => {
        console.error('Tiempo de espera agotado:', targetUrl);

        proxyReq.destroy(new Error('Timeout del origen'));

        if (!res.headersSent) {
            res.status(504).send('Tiempo de espera agotado');
        }
    });

    proxyReq.on('error', err => {
        console.error('Error de conexión:', err.message);

        if (!res.headersSent) {
            res.status(502).send('Error al conectar con el origen');
        }
    });

    req.on('aborted', () => {
        proxyReq.destroy();
    });

    res.on('close', () => {
        if (!res.writableEnded) {
            proxyReq.destroy();
        }
    });
});

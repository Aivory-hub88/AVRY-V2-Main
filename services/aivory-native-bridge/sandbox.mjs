import { z } from 'zod';

const SANDBOX_URL = (process.env.AVRY_SANDBOX_URL || 'http://127.0.0.1:8097').replace(/\/$/, '');
const SANDBOX_API_KEY = (process.env.SANDBOX_API_KEY || '').trim();

async function callSandbox(path, body) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (SANDBOX_API_KEY) headers.Authorization = `Bearer ${SANDBOX_API_KEY}`;
    const resp = await fetch(`${SANDBOX_URL}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const rawText = await resp.text();
    let data = {};
    try { data = rawText ? JSON.parse(rawText) : {}; } catch {}
    if (!resp.ok) {
      return { ok: false, error: data.error || rawText || `Sandbox HTTP ${resp.status}` };
    }
    if (data.artifact_id) data.artifact_url = `/api/v1/sandbox/artifacts/${data.artifact_id}`;
    if (data.thumbnail_id) data.thumbnail_url = `/api/v1/sandbox/thumbnails/${data.thumbnail_id}`;
    return { ok: true, data };
  } catch (e) {
    return { ok: false, error: e.name === 'AbortError' ? 'Sandbox timed out' : e.message };
  } finally {
    clearTimeout(timer);
  }
}

export function registerSandboxTools(server) {
  server.registerTool(
    'sandbox_render_document',
    {
      description: 'Render a PDF document, invoice, or report via Typst in the Rust sandbox and return both artifact_url (/api/v1/sandbox/artifacts/<id>) and thumbnail_url (/api/v1/sandbox/thumbnails/<id>). Required fields by mode: mode=invoice requires invoice_number, issue_date, seller_name, client_name, items; mode=report requires title, sections; mode=typst requires markup. Always include both returned URLs verbatim in your reply so the user sees the live preview card and Download button.',
      inputSchema: {
        mode: z.enum(['invoice', 'report', 'typst']),
        title: z.string().max(200).optional(),
        markup: z.string().max(100_000).optional(),
        invoice_number: z.string().max(80).optional(),
        issue_date: z.string().max(40).optional(),
        due_date: z.string().max(40).optional(),
        seller_name: z.string().max(200).optional(),
        seller_email: z.string().max(200).optional(),
        client_name: z.string().max(200).optional(),
        client_email: z.string().max(200).optional(),
        currency: z.string().max(10).optional(),
        notes: z.string().max(2000).optional(),
        items: z.array(z.object({
          description: z.string().max(400),
          quantity: z.number(),
          unit_price: z.number(),
        })).optional(),
        subtitle: z.string().max(300).optional(),
        author: z.string().max(200).optional(),
        sections: z.array(z.object({
          heading: z.string().max(300),
          body: z.string().max(20_000),
        })).optional(),
      },
    },
    async (args) => {
      const res = await callSandbox('/render/document', args);
      if (!res.ok) return { content: [{ type: 'text', text: `Error: ${res.error}` }], isError: true };
      return { content: [{ type: 'text', text: JSON.stringify(res.data) }] };
    }
  );

  server.registerTool(
    'sandbox_render_sheet',
    {
      description: 'Generate an Excel (.xlsx) workbook with formulas/formatting in the Rust sandbox and return both artifact_url (/api/v1/sandbox/artifacts/<id>) and thumbnail_url (/api/v1/sandbox/thumbnails/<id>). Always include both returned URLs verbatim in your reply so the user sees the live preview card and Download button.',
      inputSchema: {
        filename: z.string().max(120).optional(),
        sheets: z.array(z.object({
          name: z.string().max(64),
          headers: z.array(z.string().max(200)),
          rows: z.array(z.array(z.union([z.number(), z.boolean(), z.string(), z.null()]))),
        })).min(1),
      },
    },
    async (args) => {
      const res = await callSandbox('/render/sheet', args);
      if (!res.ok) return { content: [{ type: 'text', text: `Error: ${res.error}` }], isError: true };
      return { content: [{ type: 'text', text: JSON.stringify(res.data) }] };
    }
  );

  server.registerTool(
    'sandbox_extract_pdf',
    {
      description: 'Extract plain text from a PDF in the Rust sandbox using either an existing sandbox artifact_id or base64-encoded PDF bytes (pdf_base64).',
      inputSchema: {
        artifact_id: z.string().min(1).max(128).optional(),
        pdf_base64: z.string().min(1).max(4_000_000).optional(),
      },
    },
    async (args) => {
      const res = await callSandbox('/extract/pdf', args);
      if (!res.ok) return { content: [{ type: 'text', text: `Error: ${res.error}` }], isError: true };
      return { content: [{ type: 'text', text: JSON.stringify(res.data) }] };
    }
  );

  server.registerTool(
    'sandbox_exec',
    {
      description: 'Run a command in an isolated temporary PTY sandbox and return exit_code, output, and thumbnail_url (/api/v1/sandbox/thumbnails/<id>). Include thumbnail_url verbatim in your reply when showing command output.',
      inputSchema: {
        command: z.string().min(1).max(200),
        args: z.array(z.string().max(1000)).default([]),
        timeout_secs: z.number().int().min(1).max(60).optional(),
      },
    },
    async (args) => {
      const res = await callSandbox('/exec', args);
      if (!res.ok) return { content: [{ type: 'text', text: `Error: ${res.error}` }], isError: true };
      return { content: [{ type: 'text', text: JSON.stringify(res.data) }] };
    }
  );
}

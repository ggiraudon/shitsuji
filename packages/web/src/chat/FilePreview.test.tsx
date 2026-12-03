import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FilePreview, FileReferences, sandboxDocument } from './FilePreview';

afterEach(() => vi.unstubAllGlobals());

function textResponse(body: string): Response {
  return { ok: true, status: 200, text: async () => body } as Response;
}

describe('a file preview', () => {
  it('shows an image from the authenticated file API', () => {
    render(
      <FilePreview
        file={{ path: 'sessions/1/images/chart.png', name: 'chart.png' }}
        onClose={() => undefined}
      />,
    );
    const image = screen.getByRole('img', { name: 'chart.png' });
    expect(image).toHaveAttribute('src', expect.stringContaining('/api/files?path='));
    expect(screen.getByRole('link', { name: 'Download chart.png' })).toHaveAttribute(
      'download',
      'chart.png',
    );
  });

  it('shows text fetched from the workspace', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => textResponse('hello from the workspace')),
    );
    render(
      <FilePreview
        file={{ path: 'reports/notes.txt', name: 'notes.txt' }}
        onClose={() => undefined}
      />,
    );
    expect(await screen.findByText('hello from the workspace')).toBeInTheDocument();
  });

  it('shows a PDF in an iframe and offers the download', async () => {
    render(
      <FilePreview
        file={{ path: 'reports/summary.pdf', name: 'summary.pdf' }}
        onClose={() => undefined}
      />,
    );
    const frame = screen.getByTitle('Preview of summary.pdf');
    expect(frame).toHaveAttribute('src', expect.stringContaining('/api/files?path='));
    const link = screen.getByRole('link', { name: 'Download summary.pdf' });
    expect(link).toHaveAttribute('href', expect.stringContaining('download=1'));
    expect(link).toHaveAttribute('download', 'summary.pdf');
  });

  it('opens generated HTML only in a sandboxed srcdoc iframe', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => textResponse('<!doctype html><h1>Report</h1><script>alert(1)</script>')),
    );
    render(
      <FilePreview
        file={{ path: 'reports/report.html', name: 'report.html' }}
        onClose={() => undefined}
      />,
    );
    const frame = (await screen.findByTitle('Preview of report.html')) as HTMLIFrameElement;
    expect(frame.getAttribute('sandbox')).toBe('');
    expect(frame.getAttribute('src')).toBeNull();
    expect(frame.getAttribute('srcdoc')).toContain('<h1>Report</h1>');
    expect(frame.getAttribute('srcdoc')).toContain('Content-Security-Policy');
    expect(frame.getAttribute('srcdoc')).not.toContain('blob:');
  });

  it('adds a no-network CSP to the sandboxed document', () => {
    const document = sandboxDocument('<p>hi</p>');
    expect(document).toContain("default-src 'none'");
    expect(document).toContain('<p>hi</p>');
  });
});

describe('file references in a reply', () => {
  it('turns a named workspace file into a preview chip and opens it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => textResponse('<h1>Report</h1>')),
    );
    render(<FileReferences text="The report is ready: [report.html](reports/report.html)" />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Preview report.html' }));
    expect(
      await screen.findByRole('dialog', { name: 'Preview of report.html' }),
    ).toBeInTheDocument();
    const frame = await screen.findByTitle('Preview of report.html');
    expect(frame.getAttribute('sandbox')).toBe('');
  });

  it('still offers a download for a file with no preview', async () => {
    render(<FileReferences text="Here is [archive.zip](exports/archive.zip)." />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Preview archive.zip' }));
    const dialog = screen.getByRole('dialog', { name: 'Preview of archive.zip' });
    expect(dialog).toHaveTextContent(/no preview/i);
    expect(within(dialog).getByRole('link', { name: 'Download archive.zip' })).toHaveAttribute(
      'href',
      expect.stringContaining('download=1'),
    );
  });

  it('ignores links that are not workspace files', () => {
    render(<FileReferences text="See [the site](https://example.com/report.pdf)" />);
    expect(screen.queryByRole('button', { name: /Preview/ })).not.toBeInTheDocument();
  });
});

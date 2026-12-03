import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi, type Mock } from 'vitest';
import { Composer } from './Composer';

type Send = (text: string, files?: readonly File[]) => Promise<boolean>;

function renderComposer(onSend: Mock<Send> = vi.fn<Send>(async () => true)) {
  render(<Composer running={false} stopping={false} onSend={onSend} onStop={() => undefined} />);
  return onSend;
}

const textFile = () => new File(['hello'], 'notes.txt', { type: 'text/plain' });
const imageFile = () => new File([new Uint8Array([1, 2, 3])], 'photo.png', { type: 'image/png' });

describe('the composer attachments', () => {
  it('attaches through the button and sends the files with the message', async () => {
    const onSend = renderComposer();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Message'), 'Please read this');
    await user.upload(screen.getByLabelText('Attach files'), [textFile(), imageFile()]);

    expect(await screen.findByText('notes.txt')).toBeInTheDocument();
    expect(screen.getByText('photo.png')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    const [text, files] = onSend.mock.calls[0]!;
    expect(text).toBe('Please read this');
    expect(files?.map((file: File) => file.name)).toEqual(['notes.txt', 'photo.png']);
    expect(screen.queryByText('notes.txt')).not.toBeInTheDocument();
  });

  it('accepts a drop on the composer', async () => {
    const onSend = renderComposer();
    const form = document.querySelector('form.composer')!;
    fireEvent.drop(form, { dataTransfer: { files: [textFile()], types: ['Files'] } });

    expect(await screen.findByText('notes.txt')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect((onSend.mock.calls[0]![1] as File[]).map((file) => file.name)).toEqual(['notes.txt']);
  });

  it('accepts a pasted image', async () => {
    const onSend = renderComposer();
    const user = userEvent.setup();
    await user.type(screen.getByLabelText('Message'), 'What is this?');
    fireEvent.paste(screen.getByLabelText('Message'), {
      clipboardData: { files: [imageFile()] },
    });

    expect(await screen.findByText('photo.png')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect((onSend.mock.calls[0]![1] as File[]).map((file) => file.name)).toEqual(['photo.png']);
  });

  it('sends an image with no text', async () => {
    const onSend = renderComposer();
    const user = userEvent.setup();
    await user.upload(screen.getByLabelText('Attach files'), imageFile());

    const send = screen.getByRole('button', { name: 'Send' });
    expect(send).toBeEnabled();
    await user.click(send);
    await waitFor(() => expect(onSend).toHaveBeenCalledWith('', expect.any(Array)));
  });

  it('explains an oversized image and keeps it out of the message', async () => {
    renderComposer();
    const file = imageFile();
    Object.defineProperty(file, 'size', { value: 5 * 1024 * 1024 + 1 });
    fireEvent.change(screen.getByLabelText('Attach files'), { target: { files: [file] } });

    expect(await screen.findByRole('alert')).toHaveTextContent(/5 MB/);
    expect(screen.queryByText('photo.png')).not.toBeInTheDocument();
  });

  it('lets the owner remove a pending file', async () => {
    renderComposer();
    const user = userEvent.setup();
    await user.upload(screen.getByLabelText('Attach files'), textFile());
    await user.click(screen.getByRole('button', { name: 'Remove notes.txt' }));
    expect(screen.queryByText('notes.txt')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });
});

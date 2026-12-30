import React, { useEffect, useRef, useState } from 'react';
import { Send, Paperclip, Images, X, Undo2, Trash2, MessageSquareText, SlidersHorizontal, Columns2, Sparkles, Loader2, KeyRound, Cloud, Cpu } from 'lucide-react';
import { useLibrary } from '../store/library';
import { useDevelop } from '../store/develop';
import { useApp } from '../store/app';
import { Viewer } from '../develop/Viewer';
import { useEditorPhoto } from './Develop';
import { Empty, Seg } from '../components/ui';
import { Thumb } from '../components/Thumb';
import { goWorkspace } from '../services/actions';
import { api } from '../api';
import { useEditChat, runChatMessage, type ChatMessage } from '../services/editChat';
import { CHAT_SUGGESTIONS } from '@shared/editChat';
import { uid } from '@shared/edit';
import { isSupported } from '@shared/formats';

/**
 * Edit Chat: describe the edit in your own words, optionally attach reference
 * photos, and PhotoStudio turns it into regular, editable settings.
 */
export function EditChatWorkspace() {
  const photo = useEditorPhoto();
  const photos = useLibrary(s => s.photos);
  const compare = useDevelop(s => s.compare);

  if (!photos.length) {
    return <div className="center"><Empty kind="library" title="No photos to edit"><p>Import photos in the Library first.</p><button className="btn primary" onClick={() => goWorkspace('library')}>Go to Library</button></Empty></div>;
  }

  return (
    <>
      <div className="center">
        <div className="chat-viewer-bar">
          <span className="text-1 ellipsis grow">{photo?.filename}</span>
          <button className={`btn sm${compare === 'side' ? ' active' : ''}`} onClick={() => useDevelop.getState().setCompare(compare === 'side' ? 'off' : 'side')} title="Show the photo before and after (\)"><Columns2 size={13} />Before / After</button>
          <button className="btn sm" onClick={() => goWorkspace('develop')} title="Open every slider the chat changed"><SlidersHorizontal size={13} />Fine-tune in Develop</button>
        </div>
        <Viewer photo={photo} />
      </div>
      <ChatPanel />
    </>
  );
}

type ClaudeStatus = Awaited<ReturnType<typeof api.claudeStatus>>;

/** Shared Claude state for the chat panel and settings. */
export function useClaudeStatus() {
  const [status, setStatus] = useState<ClaudeStatus | null>(null);
  useEffect(() => { api.claudeStatus().then(setStatus).catch(() => setStatus(null)); }, []);
  return [status, setStatus] as const;
}

/** Paste / replace / remove the Anthropic API key. The key goes to the main process and is stored encrypted. */
export function ClaudeKeyForm({ status, onChange }: { status: ClaudeStatus | null; onChange(s: ClaudeStatus): void }) {
  const [key, setKey] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const save = async () => {
    setErr(null);
    if (!/^sk-ant-/.test(key.trim())) { setErr('That does not look like an Anthropic API key (they start with sk-ant-).'); return; }
    try { onChange(await api.setClaudeKey(key.trim())); setKey(''); }
    catch (e: any) { setErr(String(e?.message ?? e).replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')); }
  };
  return (
    <div className="claude-key">
      {status?.source === 'saved' ? (
        <div className="row"><KeyRound size={13} className="accent" /><span className="grow small">API key saved (encrypted on this computer)</span>
          <button className="btn sm ghost" onClick={async () => onChange(await api.setClaudeKey(null))}>Remove</button></div>
      ) : status?.source === 'environment' ? (
        <p className="small text-1">Using the ANTHROPIC_API_KEY from the environment.</p>
      ) : (<>
        <p className="small text-1">Paste an Anthropic API key. Create one at <a href="https://platform.claude.com/settings/keys" target="_blank" rel="noreferrer">platform.claude.com</a>.</p>
        <div className="row">
          <input className="input grow" type="password" placeholder="sk-ant-…" value={key} onChange={e => setKey(e.target.value)} onKeyDown={e => { e.stopPropagation(); if (e.key === 'Enter') save(); }} />
          <button className="btn sm primary" disabled={!key.trim()} onClick={save}>Save</button>
        </div>
      </>)}
      {err && <p className="small" style={{ color: 'var(--danger)' }}>{err}</p>}
    </div>
  );
}

function ChatPanel() {
  const photoId = useDevelop(s => s.photoId);
  const activePhoto = useLibrary(s => s.photos.find(p => p.id === s.activeId) ?? null);
  const messages = useEditChat(s => (photoId != null ? s.threads[photoId] : undefined)) ?? [];
  const pending = useEditChat(s => s.pending);
  const busy = useEditChat(s => s.busy);
  const loadingRefs = useEditChat(s => s.loadingRefs);
  const historyIndex = useDevelop(s => s.index);
  const [text, setText] = useState('');
  const [picker, setPicker] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const toast = useApp(s => s.toast);
  const claudeOn = useApp(s => !!s.settings?.ai.claudeChat);
  const updateSettings = useApp(s => s.updateSettings);
  const [claude, setClaude] = useClaudeStatus();
  const useClaude = claudeOn && !!claude?.hasKey;

  useEffect(() => { listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' }); }, [messages.length, messages[messages.length - 1]?.status]);

  const addRef = async (src: Parameters<ReturnType<typeof useEditChat.getState>['addReference']>[0]) => {
    try { await useEditChat.getState().addReference(src); }
    catch (err: any) { toast({ kind: 'error', title: 'Could not add the reference photo', body: String(err?.message ?? err) }); }
  };

  // Files dropped anywhere on the window while this workspace is open
  useEffect(() => {
    const onDrop = (e: Event) => { for (const p of (e as CustomEvent<string[]>).detail) addRef({ kind: 'file', path: p }); };
    window.addEventListener('photostudio:chat-drop', onDrop);
    return () => window.removeEventListener('photostudio:chat-drop', onDrop);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const send = async (override?: string) => {
    const body = (override ?? text).trim();
    const chat = useEditChat.getState();
    const photo = activePhoto;
    if (busy || !photo || photoId !== photo.id) return;
    if (!body && !chat.pending.length) return;
    const refs = chat.pending;
    chat.push(photo.id, { id: uid('u'), role: 'user', text: body, refs: refs.map(r => ({ id: r.id, label: r.label, url: r.url })) });
    const replyId = uid('a');
    chat.push(photo.id, { id: replyId, role: 'assistant', text: useClaude ? 'Asking Claude…' : refs.length ? 'Matching your reference…' : 'Editing…', status: 'working' });
    useEditChat.setState({ busy: true, pending: [] });
    setText('');
    try {
      const r = await runChatMessage(photo, body, refs, { useClaude, history: (useEditChat.getState().threads[photo.id] ?? []).slice(0, -2) });
      useEditChat.getState().patch(photo.id, replyId, { text: r.reply, changes: r.changes, status: r.status, historyIndex: r.historyIndex, engine: r.engine });
    } catch (err: any) {
      useEditChat.getState().patch(photo.id, replyId, { text: `Something went wrong: ${err?.message ?? err}`, status: 'error' });
    } finally {
      useEditChat.setState({ busy: false });
      inputRef.current?.focus();
    }
  };

  const undo = (m: ChatMessage) => {
    const dev = useDevelop.getState();
    if (m.historyIndex == null || dev.index !== m.historyIndex) return;
    dev.undo();
    if (photoId != null) useEditChat.getState().push(photoId, { id: uid('a'), role: 'assistant', text: 'Undone. The photo is back to how it was before that message.', status: 'info' });
  };

  const onPanelDrop = (e: React.DragEvent) => {
    // Thumbnails dragged from the filmstrip carry no files; real files are handled by the window drop handler.
    setDragOver(false);
    const paths = Array.from(e.dataTransfer.files).map(f => api.pathForFile(f)).filter(p => p && isSupported(p));
    if (!paths.length) return;
    e.preventDefault(); e.stopPropagation();
    for (const p of paths) addRef({ kind: 'file', path: p });
  };

  const others = useLibrary(s => s.photos).filter(p => p.id !== photoId).slice(0, 120);

  return (
    <aside className={`chat-panel${dragOver ? ' drag' : ''}`}
      onDragOver={e => { if (Array.from(e.dataTransfer.types).includes('Files')) { e.preventDefault(); setDragOver(true); } }}
      onDragLeave={() => setDragOver(false)} onDrop={onPanelDrop}>
      <div className="toolstrip">
        <MessageSquareText size={15} className="accent" />
        <span className="text-0" style={{ fontWeight: 600 }}>Edit Chat</span>
        <span className="grow" />
        <Seg<'local' | 'claude'> value={claudeOn ? 'claude' : 'local'} onChange={v => updateSettings({ ai: { claudeChat: v === 'claude' } })} options={[
          { value: 'local', label: <><Cpu size={11} /> Built-in</>, title: 'Built-in rules on this computer. Nothing is sent anywhere.' },
          { value: 'claude', label: <><Cloud size={11} /> Claude</>, title: 'Claude understands any wording and looks at the photo. Your message, this photo and references are sent to Anthropic.' },
        ]} />
        <button className="icon-btn" disabled={!messages.length || busy} onClick={() => photoId != null && useEditChat.getState().clear(photoId)} title="Clear this conversation (your edits stay)" aria-label="Clear conversation"><Trash2 size={14} /></button>
      </div>

      {claudeOn && (
        <div className="claude-banner">
          {claude?.hasKey
            ? <p className="small text-1"><Cloud size={12} className="accent" /> Claude ({claude.model}) reads your message and sees this photo and any references. They are sent to Anthropic for each message.</p>
            : <p className="small text-0"><Cloud size={12} className="accent" /> To use Claude, add an API key. Until then the built-in rules are used.</p>}
          {(!claude?.hasKey || claude.source === 'saved') && <ClaudeKeyForm status={claude} onChange={setClaude} />}
        </div>
      )}
      <div className="chat-list" ref={listRef}>
        {!messages.length && (
          <div className="chat-intro">
            <Sparkles size={20} className="accent" />
            <p className="text-0">Tell me how you want this photo edited.</p>
            <p className="text-1 small">Write it in your own words. You can name areas (sky, subject, background), colours, a look, or attach reference photos and say “edit it like this”. Every change becomes normal sliders you can fine-tune or undo.</p>
            <div className="chat-suggestions">
              {CHAT_SUGGESTIONS.map(s => <button key={s} className="chip" disabled={busy || !activePhoto} onClick={() => send(s)}>{s}</button>)}
            </div>
          </div>
        )}
        {messages.map((m, i) => {
          const isLastEdit = m.role === 'assistant' && m.status === 'done' && m.historyIndex != null && m.historyIndex === historyIndex && !messages.slice(i + 1).some(x => x.role === 'assistant' && x.status === 'done');
          return (
            <div key={m.id} className={`chat-msg ${m.role}${m.status ? ' ' + m.status : ''}`}>
              {m.refs && m.refs.length > 0 && (
                <div className="chat-refs">{m.refs.map(r => <img key={r.id} src={r.url} alt={r.label} title={r.label} />)}</div>
              )}
              {(m.text || m.role === 'assistant') && (
                <div className="chat-bubble">
                  {m.status === 'working' && <Loader2 size={13} className="spin" />}
                  <span className="selectable">{m.text || (m.refs?.length ? 'Edit it like this' : '')}</span>
                  {m.changes && m.changes.length > 0 && (
                    <ul className="chat-changes">{m.changes.map(c => <li key={c}>{c}</li>)}</ul>
                  )}
                  {m.engine === 'claude' && m.status !== 'working' && <span className="engine-tag">Claude</span>}
                  {isLastEdit && <button className="btn sm ghost" onClick={() => undo(m)}><Undo2 size={12} />Undo</button>}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="chat-composer">
        {(pending.length > 0 || loadingRefs > 0) && (
          <div className="chat-pending">
            {pending.map(r => (
              <div key={r.id} className="chat-pending-ref" title={r.label}>
                <img src={r.url} alt={r.label} />
                <button className="icon-btn sm" onClick={() => useEditChat.getState().removeReference(r.id)} aria-label={`Remove ${r.label}`}><X size={11} /></button>
              </div>
            ))}
            {loadingRefs > 0 && <div className="chat-pending-ref loading"><Loader2 size={14} className="spin" /></div>}
          </div>
        )}
        {picker && (
          <div className="chat-picker">
            <div className="row"><span className="text-1 small grow">Use a catalog photo (with its edits) as a reference</span><button className="icon-btn sm" onClick={() => setPicker(false)} aria-label="Close"><X size={12} /></button></div>
            <div className="ref-catalog">
              {others.map(p => (
                <div key={p.id} className="ref-cat" role="button" title={p.filename} onClick={() => { setPicker(false); addRef({ kind: 'photo', photo: p }); }}><Thumb photo={p} /></div>
              ))}
              {!others.length && <span className="text-1 small">No other photos in the catalog.</span>}
            </div>
          </div>
        )}
        <textarea ref={inputRef} className="chat-input" rows={3} value={text} disabled={!activePhoto}
          placeholder={pending.length ? 'Say how to use the reference, e.g. “match the colours only, 70%”, or just send' : 'e.g. warmer, lift the shadows, darker sky, film look…'}
          onChange={e => setText(e.target.value)}
          onKeyDown={e => { e.stopPropagation(); if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }} />
        <div className="row chat-actions">
          <button className="icon-btn" disabled={busy || pending.length >= 4} onClick={async () => { const p = await api.pickImage(); if (p) addRef({ kind: 'file', path: p }); }} title="Attach a reference photo from a file" aria-label="Attach reference photo"><Paperclip size={15} /></button>
          <button className={`icon-btn${picker ? ' active' : ''}`} disabled={busy || pending.length >= 4} onClick={() => setPicker(v => !v)} title="Use a catalog photo as reference" aria-label="Pick reference from catalog"><Images size={15} /></button>
          <span className="text-1 small grow">{useClaude ? 'Sent to Claude' : 'Runs on this computer'}</span>
          <button className="btn primary sm" disabled={busy || loadingRefs > 0 || !activePhoto || (!text.trim() && !pending.length)} onClick={() => send()}>
            {busy ? <Loader2 size={13} className="spin" /> : <Send size={13} />}Send
          </button>
        </div>
      </div>
      {dragOver && <div className="chat-drop">Drop to attach as reference</div>}
    </aside>
  );
}

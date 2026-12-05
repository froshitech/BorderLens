import React, { useEffect, useRef, useState } from 'react';
import {
  AltArrowLeftLinearIcon,
  AddCircleLinearIcon,
  AddSquareLinearIcon,
  TrashBinTrashLinearIcon,
  MagicWand2LinearIcon,
  PenLinearIcon,
} from '@solar-icons/react';

const MIN_SIZE = 40;

export default function TemplateEditorView({
  template, templates = [], builtinTemplates = [], hiddenBuiltins = [], customTemplates = [],
  onToggleBuiltin, onToggleCustom, onAddTemplate, onSaveTemplate, onSelectTemplate,
  onUpdateSlot, onUpdateFitMode, onRenameTemplate, onAutoDetectSlots, onAddSlot, onDeleteSlot, onBack,
  onDeleteTemplate,
}) {
  const canvasRef = useRef(null);
  const backgroundRef = useRef(null);
  const [templateSrc, setTemplateSrc] = useState(null);
  const [imageDimensions, setImageDimensions] = useState(null);
  const [selectedIndex, setSelectedIndex] = useState(null);
  const [interaction, setInteraction] = useState(null);
  const [detectingSlots, setDetectingSlots] = useState(false);
  const [detectError, setDetectError] = useState(null);
  const [renderedSize, setRenderedSize] = useState(null);
  const [editingId, setEditingId] = useState(null);
  const [editingName, setEditingName] = useState('');
  const [nameDraft, setNameDraft] = useState(template?.name || '');
  const width = imageDimensions?.width || template?.width || (template?.orientation === 'landscape' ? 1900 : 900);
  const height = imageDimensions?.height || template?.height || (template?.orientation === 'landscape' ? 900 : 1900);
  const slots = template?.slots || [];

  useEffect(() => {
    setNameDraft(template?.name || '');
  }, [template?.id, template?.name]);

  useEffect(() => {
    let cancelled = false;
    setImageDimensions(null);
    setRenderedSize(null);
    if (!template?.overlayPngPath) return undefined;
    Promise.all([
      window.electronAPI.getTemplateThumbnail(template.overlayPngPath),
      window.electronAPI.getTemplateInfo(template.overlayPngPath),
    ]).then(([url, info]) => {
      if (cancelled) return;
      setTemplateSrc(url);
      if (info?.width && info?.height) setImageDimensions({ width: info.width, height: info.height });
    }).catch(() => {
      if (!cancelled) setTemplateSrc(null);
    });
    return () => { cancelled = true; };
  }, [template]);

  useEffect(() => {
    const image = backgroundRef.current;
    if (!image) return undefined;
    const measure = () => {
      const rect = image.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setRenderedSize({ width: Math.round(rect.width), height: Math.round(rect.height) });
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(image);
    return () => observer.disconnect();
  }, [templateSrc, imageDimensions]);

  useEffect(() => {
    if (!interaction) return undefined;
    const move = event => {
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect) return;
      const dx = event.clientX - interaction.startX;
      const dy = event.clientY - interaction.startY;
      let { x, y, w, h } = interaction.origin;
      if (interaction.mode === 'move') {
        x = Math.max(0, Math.min(rect.width - w, interaction.origin.x + dx));
        y = Math.max(0, Math.min(rect.height - h, interaction.origin.y + dy));
      } else {
        w = Math.max(MIN_SIZE, Math.min(rect.width - interaction.origin.x, interaction.origin.w + dx));
        h = Math.max(MIN_SIZE, Math.min(rect.height - interaction.origin.y, interaction.origin.h + dy));
      }
      setInteraction(current => current ? { ...current, draft: { x, y, w, h } } : current);
    };

    const stop = () => {
      const rect = canvasRef.current?.getBoundingClientRect();
      const draft = interaction.draft;
      if (rect && draft) {
        const nativeWidth = imageDimensions?.width || backgroundRef.current?.naturalWidth || width;
        const nativeHeight = imageDimensions?.height || backgroundRef.current?.naturalHeight || height;
        const scaleX = nativeWidth / rect.width;
        const scaleY = nativeHeight / rect.height;
        const values = {
          x: Math.round(draft.x * scaleX),
          y: Math.round(draft.y * scaleY),
          w: Math.round(draft.w * scaleX),
          h: Math.round(draft.h * scaleY),
        };
        Object.entries(values).forEach(([axis, value]) => onUpdateSlot(template.id, interaction.index, axis, value));
      }
      setInteraction(null);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', stop, { once: true });
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', stop);
    };
  }, [interaction, template, width, height, imageDimensions, onUpdateSlot]);

  const deleteTemplate = () => {
    if (!template?.isCustom || !onDeleteTemplate) return;
    if (window.confirm(`Delete template "${template.name}"?`)) onDeleteTemplate(template.id);
  };

  const startInteraction = (event, index, mode) => {
    event.preventDefault();
    event.stopPropagation();
    const slot = slots[index];
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect || !slot) return;
    const nativeWidth = imageDimensions?.width || backgroundRef.current?.naturalWidth || width;
    const nativeHeight = imageDimensions?.height || backgroundRef.current?.naturalHeight || height;
    const slotWidth = slot.w ?? slot.width;
    const slotHeight = slot.h ?? slot.height;
    setSelectedIndex(index);
    setInteraction({
      index,
      mode,
      startX: event.clientX,
      startY: event.clientY,
      origin: {
        x: slot.x * rect.width / nativeWidth,
        y: slot.y * rect.height / nativeHeight,
        w: slotWidth * rect.width / nativeWidth,
        h: slotHeight * rect.height / nativeHeight,
      },
      draft: {
        x: slot.x * rect.width / nativeWidth,
        y: slot.y * rect.height / nativeHeight,
        w: slotWidth * rect.width / nativeWidth,
        h: slotHeight * rect.height / nativeHeight,
      },
    });
  };

  const autoDetectSlots = async () => {
    if (!onAutoDetectSlots) return;
    setDetectingSlots(true);
    setDetectError(null);
    try {
      await onAutoDetectSlots();
    } catch (error) {
      setDetectError(error.message || 'Could not detect transparent slots.');
    } finally {
      setDetectingSlots(false);
    }
  };

  const addTemplate = async layoutMode => {
    const next = await onAddTemplate(layoutMode);
    if (next) onSaveTemplate({ ...next, orientation: layoutMode, layoutMode });
  };

  const startInlineRename = (item, event) => {
    event?.stopPropagation();
    setEditingId(item.id);
    setEditingName(item.name || '');
  };

  const commitInlineRename = () => {
    if (editingId && onRenameTemplate && editingName.trim()) {
      onRenameTemplate(editingId, editingName.trim());
    }
    setEditingId(null);
    setEditingName('');
  };

  const cancelInlineRename = () => {
    setEditingId(null);
    setEditingName('');
  };

  return (
    <div className="template-editor-page">
      <header className="template-editor-header">
        <div>
          <button className="back-btn" onClick={onBack} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem' }}>
            <AltArrowLeftLinearIcon size={16} /> Back to Settings
          </button>
          <h1>Visual Template Editor</h1>
          <p>{template ? `${template.name} · ${width}×${height}px` : 'No Template Selected'}</p>
        </div>
      </header>
      <div className="template-editor-layout">
        <aside className="template-editor-toolbar">
          <h3>Tools &amp; Library</h3>
          <p>Choose a template, then drag slots to position them. Drag the orange corner to resize.</p>
          <div className="template-editor-library">
            {templates.map(item => {
              const isEditing = editingId === item.id;
              return (
                <div key={item.id} className={`template-editor-library-row ${item.id === template?.id ? 'template-editor-library-row--active' : ''}`}>
                  {isEditing ? (
                    <input
                      type="text"
                      className="template-editor-rename-input"
                      value={editingName}
                      autoFocus
                      onFocus={e => e.target.select()}
                      onChange={e => setEditingName(e.target.value)}
                      onBlur={commitInlineRename}
                      onKeyDown={e => {
                        if (e.key === 'Enter') commitInlineRename();
                        if (e.key === 'Escape') cancelInlineRename();
                      }}
                      aria-label={`Rename ${item.name}`}
                    />
                  ) : (
                    <>
                      <button
                        className="template-editor-select-btn"
                        onClick={() => onSelectTemplate(item.id)}
                        onDoubleClick={e => startInlineRename(item, e)}
                        title="Click to select, double-click to rename"
                      >
                        {item.name}
                      </button>
                      <button
                        type="button"
                        className="template-editor-rename-btn"
                        onClick={e => startInlineRename(item, e)}
                        title="Rename template"
                        aria-label={`Rename ${item.name}`}
                      >
                        <PenLinearIcon size={13} />
                      </button>
                    </>
                  )}
                  <label title="Show template on guest selection">
                    <input type="checkbox" checked={item.isCustom ? item.enabled !== false : !hiddenBuiltins.includes(item.id)} onChange={() => item.isCustom ? onToggleCustom(item.id) : onToggleBuiltin(item.id)} />
                    <span />
                  </label>
                </div>
              );
            })}
          </div>
          <button className="settings-add-btn" onClick={() => addTemplate('portrait')} style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '0.45rem' }}>
            <AddCircleLinearIcon size={16} /> Add Portrait Template
          </button>
          <button className="settings-add-btn" onClick={() => addTemplate('landscape')} style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '0.45rem' }}>
            <AddCircleLinearIcon size={16} /> Add Landscape Template
          </button>
          {template?.isCustom && (
            <button className="template-delete-btn" onClick={deleteTemplate} style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '0.45rem' }}>
              <TrashBinTrashLinearIcon size={16} /> Delete Template
            </button>
          )}
        </aside>
        <main className="template-editor-canvas-wrap">
          {template ? (
            <div ref={canvasRef} className="template-editor-canvas" style={{ aspectRatio: `${width} / ${height}`, ...(renderedSize || {}) }} onPointerDown={() => setSelectedIndex(null)}>
              {templateSrc && <img ref={backgroundRef} src={templateSrc} alt="" className="template-editor-background" onLoad={event => {
                const rect = event.currentTarget.getBoundingClientRect();
                setRenderedSize({ width: Math.round(rect.width), height: Math.round(rect.height) });
                if (!imageDimensions && event.currentTarget.naturalWidth && event.currentTarget.naturalHeight) {
                  setImageDimensions({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight });
                }
              }} />}
              {slots.map((slot, index) => {
                const slotWidth = slot.w ?? slot.width;
                const slotHeight = slot.h ?? slot.height;
                const rect = canvasRef.current?.getBoundingClientRect();
                const draft = interaction?.index === index ? interaction.draft : null;
                const displaySlot = draft && rect
                  ? {
                    x: draft.x * width / rect.width,
                    y: draft.y * height / rect.height,
                    w: draft.w * width / rect.width,
                    h: draft.h * height / rect.height,
                  }
                  : { x: slot.x, y: slot.y, w: slotWidth, h: slotHeight };
                return <div key={index} className={`template-editor-slot ${selectedIndex === index ? 'template-editor-slot--active' : ''}`} style={{ left: `${displaySlot.x / width * 100}%`, top: `${displaySlot.y / height * 100}%`, width: `${displaySlot.w / width * 100}%`, height: `${displaySlot.h / height * 100}%` }} onPointerDown={event => startInteraction(event, index, 'move')}>
                  <span>Photo {index + 1}</span>
                  {selectedIndex === index && <button className="template-editor-handle" onPointerDown={event => startInteraction(event, index, 'resize')} aria-label="Resize photo slot">↘</button>}
                </div>;
              })}
            </div>
          ) : (
            <div className="template-editor-empty">Select a template from Tools &amp; Library or add a new one.</div>
          )}
        </main>
        <aside className="template-editor-layers">
          <h3>Layers</h3>
          <button className="settings-add-btn" onClick={onAddSlot} disabled={!template} style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '0.45rem' }}>
            <AddSquareLinearIcon size={16} /> Add Photo Slot
          </button>
          <button className="settings-add-btn" onClick={autoDetectSlots} disabled={!template || detectingSlots} style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: '0.45rem' }}>
            <MagicWand2LinearIcon size={16} />
            <span>{detectingSlots ? 'Detecting Slots…' : 'Auto-Detect Slots'}</span>
          </button>
          {detectError && <p className="settings-hint settings-hint--error">{detectError}</p>}
          <label className="template-editor-fit-label">
            Template name
            <input
              type="text"
              className="template-editor-name-input"
              value={nameDraft}
              disabled={!template}
              placeholder="Template name"
              onChange={e => {
                const val = e.target.value;
                setNameDraft(val);
                if (template && onRenameTemplate && val.trim()) {
                  onRenameTemplate(template.id, val);
                }
              }}
              onBlur={() => {
                if (template && !nameDraft.trim()) {
                  setNameDraft(template.name || '');
                }
              }}
              onKeyDown={e => {
                if (e.key === 'Enter') e.currentTarget.blur();
              }}
            />
          </label>
          <label className="template-editor-fit-label">Fit mode<select value={template?.fitMode || 'cover'} onChange={event => template && onUpdateFitMode(template.id, event.target.value)} disabled={!template}>
            <option value="cover">Cover</option><option value="contain">Contain</option><option value="fill">Fill</option>
          </select></label>
          <button className="template-editor-layer template-editor-layer--background" disabled={!template}>Background</button>
          {slots.map((slot, index) => (
            <div key={index} className={`template-editor-layer ${selectedIndex === index ? 'template-editor-layer--active' : ''}`}>
              <button onClick={() => setSelectedIndex(index)}>Photo {index + 1}</button>
              <button className="template-editor-delete" onClick={() => onDeleteSlot(index)} title="Delete photo slot" style={{ display: 'inline-flex', alignItems: 'center', gap: '0.2rem' }}>
                <TrashBinTrashLinearIcon size={14} />
              </button>
            </div>
          ))}
        </aside>
      </div>
    </div>
  );
}

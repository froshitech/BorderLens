import React, { Suspense } from 'react';
import TemplateSelect from './components/TemplateSelect.jsx';
import CameraView from './components/CameraView.jsx';
import ReviewView from './components/ReviewView.jsx';
import ResultView from './components/ResultView.jsx';
import useBooth from './hooks/useBooth.js';
import wordmarkLight from './assets/borderlens-wordmark-light.png';
import wordmarkDark from './assets/borderlens-wordmark-dark-cropped.png';
import { isDarkTheme } from './utils/helpers.js';
import {
  AltArrowLeftLinearIcon,
  GalleryLinearIcon,
  SettingsLinearIcon,
  CloseCircleLinearIcon,
} from '@solar-icons/react';

// Lazy-load heavier secondary views to keep startup bundle minimal
const SettingsView = React.lazy(() => import('./components/SettingsView.jsx'));
const TemplateEditorView = React.lazy(() => import('./components/TemplateEditorView.jsx'));
const GalleryView = React.lazy(() => import('./components/GalleryView.jsx'));

const ViewLoading = () => (
  <div className="view-lazy-fallback">
    <div className="spinner-large" />
  </div>
);

const App = () => {
  const {
    step, setStep, stepLabels, themes, showFlash, lightboxUrl, lightboxLabel, closeLightbox, openLightbox,
    isProcessing, activeFilter, printMsg, printerToast, hideNavbar, openGallery, openSettings, selectedTemplate, setActiveSession,
    activeSession, resultPhotoUrl, resultShareUrl, resultLoopUrl, resultReelUrl, rawFrames, activeCss, resultFilename, isPrinting, handlePrint,
    handleNewSession, sessions, sessionsLoading, formatDate, handleDeleteSession, handleDeleteSessions, outputDir, digiCamControlPath, digiCamControlAvailable,
    printers, selectedPrinter, mode, devices, selectedDeviceId, mirror, shotOverride, countdownDuration, pauseBetweenShots, flashEnabled, reelEnabled, builtinTemplates, hiddenBuiltins, customTemplates,
    activeTheme, customAccent, setActiveTheme, setCustomAccent, setCountdownDuration, setPauseBetweenShots, setFlashEnabled, setReelEnabled, cloudQrMode, setCloudQrMode, cloudStatus, testCloudConnection, saveCustomTemplate, handlePickCustomTemplate, handleRemoveCustomTemplate,
    cloudConfigForm, handleSaveCloudConfig, handleResetCloudConfig,
    toggleBuiltin, toggleCustomTemplate, updateCustomTemplateLayout, updateCustomTemplateSlots, updateCustomTemplateFitMode, renameTemplate, addCustomTemplateSlot, deleteCustomTemplateSlot, detectCustomTemplateSlots, openTemplateEditor, closeTemplateEditor, editorTemplate, allTemplates, handleTemplateSelect, allVisibleTpls, videoRef, isStreamReady, dslrLiveState, refreshDslrLiveView, launchDigiCamControlForLiveView, isCapturing, isCounting,
    countdown, betweenShotsCountdown, shotCount, capturedCount, currentShotIdx, captureDisabled, handleBackToTemplates, handleTakePhoto, switchDevice, error, retakingIdx,
    isRetaking, autoProceedSec, handleRetakeSingleShot, templateThumbSrc, templateInfo, clearAutoProceed, startAutoProceed, generateStrip, sessionTs,
    handlePrinterSave, handlePrinterTest, setSelectedPrinter, setMode, setSelectedDeviceId, setMirror, setShotOverride,
    paperType, setPaperType, printQuality, setPrintQuality, stripLayout, setStripLayout, silentPrint, setSilentPrint, handleOpenPrinterPreferences,
    eventPrintStats, stripPrintCounts, resetEventPrintStats, updateEventPrintName,
    setError, setActiveFilter, closeSettings, changeTheme, selectOutputFolder, openOutputFolder, selectDigiCamControl,
    handleFilterChange, handleGenerateStrip, dslrLiveImgRef,
    eventBranding, pickBrandLogo, pickBrandBackground, saveEventBranding,
    cloudSyncQueue, cloudSyncProgress, cloudSyncMessage, enqueueCloudSync, markCloudSynced, syncPendingCloudQueue,
    sessionAnalytics, resetSessionAnalytics, exportEventAnalyticsCsv,
  } = useBooth();

  const currentTheme = themes[activeTheme] || themes['lavender-dream'];
  const isDark = currentTheme?.mode === 'dark' || isDarkTheme(currentTheme);
  const logoSrc = isDark ? wordmarkLight : wordmarkDark;
  const showCustomBg = Boolean(
    eventBranding?.bgDataUrl &&
    (step === 'TEMPLATE_SELECTION' || step === 'REVIEW_SHOTS' || step === 'RESULT' || step === 'GALLERY')
  );

  return (
    <div className={`studio ${showCustomBg ? 'studio--custom-bg' : ''}`}>
      {showCustomBg && (
        <div
          className="studio-custom-bg-layer"
          style={{ backgroundImage: `url(${eventBranding.bgDataUrl})` }}
          aria-hidden="true"
        >
          <div
            className="studio-custom-bg-scrim"
            style={{ opacity: eventBranding.bgOverlayOpacity ?? 0.35 }}
          />
        </div>
      )}
      {showFlash && <div className="flash-overlay" />}
      {lightboxUrl && (
        <div className="lightbox-overlay" onClick={closeLightbox}>
          <div className="lightbox-box" onClick={e => e.stopPropagation()}>
            <button className="lightbox-close" onClick={closeLightbox} aria-label="Close Lightbox">
              <CloseCircleLinearIcon size={22} />
            </button>
            <p className="lightbox-label">{lightboxLabel}</p>
            {/\.(mp4|webm)(\?|$)/i.test(lightboxUrl) ? (
              <video src={lightboxUrl} controls autoPlay loop playsInline className="lightbox-img" />
            ) : (
              <img src={lightboxUrl} alt={lightboxLabel} className="lightbox-img" />
            )}
          </div>
        </div>
      )}
      {isProcessing && <div className="loading-overlay"><div className="loading-content"><div className="spinner-large" /><h3>Creating your strip...</h3><p>Applying {activeFilter !== 'normal' ? activeFilter + ' filter + ' : ''}template overlay</p></div></div>}
      {printMsg && <div className="print-toast">{printMsg}</div>}
      {printerToast && <div className="print-toast">{printerToast}</div>}
      {!hideNavbar && (
        <nav className="navbar">
          <div className="navbar-left">
            {step === 'LIVE_VIEW' && (
              <button className="nav-btn nav-btn--back inline-flex items-center gap-2" onClick={handleBackToTemplates}>
                <AltArrowLeftLinearIcon size={16} /> <span>Choose Template</span>
              </button>
            )}
            {eventBranding?.logoDataUrl ? (
              <img src={eventBranding.logoDataUrl} alt={eventBranding.title || 'Event Logo'} className="navbar-logo-image" />
            ) : eventBranding?.title ? (
              <span className="navbar-brand-title">{eventBranding.title}</span>
            ) : (
              <img src={logoSrc} alt="BorderLens" className="navbar-logo-image" />
            )}
            {eventBranding?.logoDataUrl && eventBranding?.title && (
              <span className="navbar-brand-title">{eventBranding.title}</span>
            )}
          </div>
          <div className="navbar-right">
            {step === 'SETTINGS' ? (
              <button className="nav-btn nav-btn--back inline-flex items-center gap-2" onClick={closeSettings}>
                <AltArrowLeftLinearIcon size={16} /> <span>Back to Booth</span>
              </button>
            ) : step === 'RESULT' ? null : (
              <>
                <button className="nav-btn inline-flex items-center gap-2" onClick={step !== 'GALLERY' ? openGallery : () => { if (activeSession) setActiveSession(null); else setStep(selectedTemplate ? 'LIVE_VIEW' : 'TEMPLATE_SELECTION'); }}>
                  <GalleryLinearIcon size={16} /> <span>{step === 'GALLERY' ? 'Back' : 'Gallery'}</span>
                </button>
                <button className="nav-btn nav-btn--icon inline-flex items-center gap-2" onClick={openSettings} title="Operator Settings">
                  <SettingsLinearIcon size={16} /> <span>Settings</span>
                </button>
              </>
            )}
          </div>
        </nav>
      )}
      {step === 'SETTINGS' ? (
        <Suspense fallback={<ViewLoading />}>
          <SettingsView
            outputDir={outputDir} digiCamControlPath={digiCamControlPath} digiCamControlAvailable={digiCamControlAvailable} printers={printers} selectedPrinter={selectedPrinter} mode={mode} devices={devices} selectedDeviceId={selectedDeviceId} mirror={mirror} shotOverride={shotOverride} countdownDuration={countdownDuration} pauseBetweenShots={pauseBetweenShots} flashEnabled={flashEnabled} reelEnabled={reelEnabled} builtinTemplates={builtinTemplates} hiddenBuiltins={hiddenBuiltins} customTemplates={customTemplates} allVisibleTpls={allVisibleTpls} isPrinting={isPrinting} canTestPrint={Boolean(resultFilename || (activeSession && activeSession.stripFilename))}
            onSelectOutput={selectOutputFolder} onOpenOutput={openOutputFolder} onSelectDigi={selectDigiCamControl}
            themes={themes} activeTheme={activeTheme} customAccent={customAccent} onThemeChange={changeTheme} onAccentChange={setCustomAccent}
            eventBranding={eventBranding} onPickBrandLogo={pickBrandLogo} onPickBrandBackground={pickBrandBackground} onSaveEventBranding={saveEventBranding}
            sessions={sessions} sessionAnalytics={sessionAnalytics} onExportAnalyticsCsv={exportEventAnalyticsCsv} onResetSessionAnalytics={resetSessionAnalytics}
            cloudQrMode={cloudQrMode} cloudStatus={cloudStatus} onCloudQrModeChange={setCloudQrMode} onTestCloud={testCloudConnection}
            cloudConfigForm={cloudConfigForm} onSaveCloudConfig={handleSaveCloudConfig} onResetCloudConfig={handleResetCloudConfig}
            onPrinterChange={setSelectedPrinter} onSavePrinter={handlePrinterSave} onTestPrint={handlePrinterTest}
            paperType={paperType} onPaperTypeChange={setPaperType} printQuality={printQuality} onPrintQualityChange={setPrintQuality} stripLayout={stripLayout} onStripLayoutChange={setStripLayout} silentPrint={silentPrint} onSilentPrintChange={setSilentPrint} onOpenPrinterPreferences={handleOpenPrinterPreferences}
            eventPrintStats={eventPrintStats} onResetEventPrintStats={resetEventPrintStats} onUpdateEventPrintName={updateEventPrintName}
            onModeChange={setMode} onDeviceChange={switchDevice} onMirrorChange={setMirror} onShotOverride={setShotOverride} onCountdownDuration={setCountdownDuration} onPauseBetweenShots={setPauseBetweenShots} onFlashChange={setFlashEnabled} onReelChange={setReelEnabled} onOpenVisualEditor={openTemplateEditor} onBack={closeSettings}
          />
        </Suspense>
      ) : step === 'TEMPLATE_EDITOR' ? (
        <Suspense fallback={<ViewLoading />}>
          <TemplateEditorView template={editorTemplate} templates={allTemplates} builtinTemplates={builtinTemplates} hiddenBuiltins={hiddenBuiltins} customTemplates={customTemplates} onToggleBuiltin={toggleBuiltin} onToggleCustom={toggleCustomTemplate} onAddTemplate={handlePickCustomTemplate} onSaveTemplate={saveCustomTemplate} onSelectTemplate={openTemplateEditor} onUpdateSlot={updateCustomTemplateSlots} onUpdateFitMode={updateCustomTemplateFitMode} onRenameTemplate={renameTemplate} onAutoDetectSlots={() => detectCustomTemplateSlots(editorTemplate?.id)} onAddSlot={() => addCustomTemplateSlot(editorTemplate?.id)} onDeleteSlot={index => deleteCustomTemplateSlot(editorTemplate?.id, index)} onDeleteTemplate={handleRemoveCustomTemplate} onBack={closeTemplateEditor} />
        </Suspense>
      ) : (
        <div className={'content ' + (hideNavbar ? 'content--fullscreen' : '')}>
          {step === 'TEMPLATE_SELECTION' && <TemplateSelect templates={allVisibleTpls} selectedTemplate={selectedTemplate} onSelect={handleTemplateSelect} onContinue={() => setStep('LIVE_VIEW')} onOpenEditor={openTemplateEditor} eventBranding={eventBranding} />}
          {step === 'LIVE_VIEW' && <CameraView mode={mode} videoRef={videoRef} dslrLiveImgRef={dslrLiveImgRef} mirror={mirror} isStreamReady={isStreamReady} digiCamControlAvailable={digiCamControlAvailable} dslrLiveState={dslrLiveState} onRetryDslrLiveView={refreshDslrLiveView} onLaunchDigiCamControl={launchDigiCamControlForLiveView} isCapturing={isCapturing} isCounting={isCounting} countdown={countdown} betweenShotsCountdown={betweenShotsCountdown} shotCount={shotCount} capturedCount={capturedCount} currentShotIdx={currentShotIdx} retakingIdx={retakingIdx} captureDisabled={captureDisabled} onStart={handleTakePhoto} onBack={handleBackToTemplates} error={error} rawFrames={rawFrames} />}
          {step === 'REVIEW_SHOTS' && <ReviewView rawFrames={rawFrames} activeFilter={activeFilter} activeCss={activeCss} retakingIdx={retakingIdx} isRetaking={isRetaking} isProcessing={isProcessing} templateThumbSrc={templateThumbSrc} templateInfo={{ ...templateInfo, slots: selectedTemplate?.slots || templateInfo?.slots }} fitMode={selectedTemplate?.fitMode || 'cover'} templateLayoutMode={selectedTemplate?.layoutMode || selectedTemplate?.orientation} shotCount={shotCount} autoProceedSec={autoProceedSec} onRetake={handleRetakeSingleShot} onFilter={handleFilterChange} onGenerate={handleGenerateStrip} error={error} />}
          {step === 'RESULT' && <ResultView resultPhotoUrl={resultPhotoUrl} resultShareUrl={resultShareUrl} resultLoopUrl={resultLoopUrl} resultReelUrl={resultReelUrl} rawFrames={rawFrames} activeCss={activeCss} template={selectedTemplate} resultFilename={resultFilename} isPrinting={isPrinting} printRecord={resultFilename ? stripPrintCounts[resultFilename] : null} onPrint={handlePrint} paperType={paperType} onPaperTypeChange={setPaperType} printQuality={printQuality} onPrintQualityChange={setPrintQuality} stripLayout={stripLayout} onStripLayoutChange={setStripLayout} onNewSession={handleNewSession} onLightbox={openLightbox} cloudQrMode={cloudQrMode} onCloudUploadSuccess={markCloudSynced} onCloudUploadFail={enqueueCloudSync} />}
          {step === 'GALLERY' && (
            <Suspense fallback={<ViewLoading />}>
              <GalleryView sessions={sessions} sessionsLoading={sessionsLoading} activeSession={activeSession} formatDate={formatDate} onSelect={setActiveSession} onBack={() => setActiveSession(null)} onBackToTemplates={handleBackToTemplates} onLightbox={openLightbox} onPrint={handlePrint} stripPrintCounts={stripPrintCounts} paperType={paperType} onPaperTypeChange={setPaperType} printQuality={printQuality} onPrintQualityChange={setPrintQuality} stripLayout={stripLayout} onStripLayoutChange={setStripLayout} onDelete={handleDeleteSession} onDeleteMultiple={handleDeleteSessions} cloudQrMode={cloudQrMode} cloudSyncQueue={cloudSyncQueue} cloudSyncProgress={cloudSyncProgress} cloudSyncMessage={cloudSyncMessage} onSyncPendingCloud={syncPendingCloudQueue} onCloudUploadSuccess={markCloudSynced} onCloudUploadFail={enqueueCloudSync} />
            </Suspense>
          )}
        </div>
      )}
    </div>
  );
};


export default App;

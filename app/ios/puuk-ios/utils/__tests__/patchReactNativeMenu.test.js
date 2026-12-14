const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

describe('patch-react-native-menu', () => {
  const rootDir = path.resolve(__dirname, '..', '..');
  const targetFile = path.join(
    rootDir,
    'node_modules',
    '@react-native-menu',
    'menu',
    'ios',
    'MenuViewManager.mm',
  );
  const patchScriptPath = path.join(
    rootDir,
    'scripts',
    'patch-react-native-menu.js',
  );

  test('MenuViewManager.mm is patched and imports <React/RCTBridge.h>', () => {
    expect(fs.existsSync(patchScriptPath)).toBe(true);
    expect(fs.existsSync(targetFile)).toBe(true);

    execSync(`node "${patchScriptPath}"`, { stdio: 'pipe' });

    const content = fs.readFileSync(targetFile, 'utf8');
    expect(content).not.toContain('#import "RCTBridge.h"');
    expect(content).toContain('#import <React/RCTBridge.h>');

    const rctMenuItem = path.join(
      rootDir,
      'node_modules',
      '@react-native-menu',
      'menu',
      'ios',
      'Shared',
      'RCTMenuItem.swift',
    );
    if (fs.existsSync(rctMenuItem)) {
      const swiftContent = fs.readFileSync(rctMenuItem, 'utf8');
      expect(swiftContent).toContain('imageColor.intValue != 0');
    }
  });

  test('patches Fabric row interactions once and preserves the tap trigger', () => {
    const fabricFile = path.join(
      path.dirname(targetFile),
      'NewArch',
      'MenuView.mm',
    );
    const specFile = path.join(
      path.dirname(targetFile),
      '..',
      'src',
      'NativeModuleSpecs',
      'UIMenuNativeComponent.ts',
    );
    execSync(`node "${patchScriptPath}"`, { stdio: 'pipe' });
    const patched = fs.readFileSync(fabricFile, 'utf8');
    const spec = fs.readFileSync(specFile, 'utf8');
    execSync(`node "${patchScriptPath}"`, { stdio: 'pipe' });

    expect(fs.readFileSync(fabricFile, 'utf8')).toBe(patched);
    expect(fs.readFileSync(specFile, 'utf8')).toBe(spec);
    expect(spec).toContain('puukDragUrl?: string;');
    expect(spec).toContain('puukPreview?: {');
    expect(patched).toContain('#import "PuukMenuPreview.h"');
    expect(patched).toContain('PuukCreateMenuPreview(');
    expect(patched).toContain('previewProvider:[self rowPreviewProviderForWidth:');
    expect(
      fs.readFileSync(path.join(path.dirname(fabricFile), 'PuukMenuPreview.h')),
    ).toEqual(
      fs.readFileSync(path.join(rootDir, 'scripts', 'PuukMenuPreview.h')),
    );
    expect(patched).toContain(
      '[self addInteraction:_rowContextMenuInteraction]',
    );
    expect(spec).toContain('puukTrackMenu?: boolean;');
    expect(patched).toContain('trackMenu:newViewProps.puukTrackMenu dragURL:url');
    expect(patched).toContain('[[PuukTrackContextMenu alloc] initWithSource:self');
    expect(patched).toContain('_trackMenu.dragURL = url;');
    expect(patched).toContain('[_trackMenu detach];');
    expect(patched).toContain('_view.userInteractionEnabled = !enabled;');
    for (const file of ['PuukTrackContextMenu.h', 'PuukTrackContextMenu.m']) {
      expect(fs.readFileSync(path.join(path.dirname(fabricFile), file))).toEqual(
        fs.readFileSync(path.join(rootDir, 'scripts', file)),
      );
    }
    const nativeDir = path.dirname(fabricFile);
    expect(fs.existsSync(path.join(nativeDir, 'PuukHoldMenu.mm'))).toBe(false);
    const trackMenu = fs.readFileSync(path.join(nativeDir, 'PuukTrackContextMenu.m'), 'utf8');
    expect(trackMenu).toContain('[source addInteraction:_menuInteraction]');
    expect(trackMenu).toContain('[_source addInteraction:_dragInteraction]');
    expect(trackMenu).toContain('PuukPreviewMaxWidth = 360');
    expect(trackMenu).toContain('PuukPreviewHorizontalInset = 16');
    expect(trackMenu).toContain('previewProvider:nil');
    expect(trackMenu).toContain('highlightPreviewForItemWithIdentifier:');
    expect(trackMenu).toContain('[window insertSubview:snapshot atIndex:0]');
    expect(trackMenu).toContain('[[UITargetedPreview alloc] initWithView:snapshot');
    expect(trackMenu).toContain('[snapshot removeFromSuperview]');
    expect(trackMenu).toContain('dismissalPreviewForItemWithIdentifier:');
    expect(trackMenu).toContain('previewForCancellingItem:');
    expect(trackMenu).toContain('previewCenterForSize:defaultPreview.size');
    expect(trackMenu).toContain('rowCenterInWindow:');
    expect(trackMenu).not.toContain('_dragInteraction.enabled = NO');
    expect(trackMenu).not.toContain('UITableView');
  });

  test('keeps the track card out of the initial highlight until the menu opens', () => {
    const source = fs.readFileSync(
      path.join(rootDir, 'scripts', 'PuukTrackContextMenu.m'),
      'utf8',
    );
    const highlight = source.split('highlightPreviewForItemWithIdentifier:')[1].split('\n}')[0];
    const display = source.split('willDisplayMenuForConfiguration:')[1].split('\n}')[0];
    expect(highlight).toContain('initWithFrame:lift.view.bounds');
    expect(highlight).toContain('parameters.shadowPath = [UIBezierPath bezierPath]');
    expect(highlight).not.toMatch(/initWithImage:|\.image\s*=/);
    expect(display).toContain('_menuSnapshot.image = ((UIImageView *)lift.view).image');
  });
});

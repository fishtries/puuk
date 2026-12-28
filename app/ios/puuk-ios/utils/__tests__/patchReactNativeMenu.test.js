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
    expect(spec).toContain('puukLibraryKey?: string;');
    expect(spec).toContain('puukLibraryViewport?: boolean;');
    expect(spec).toContain('puukLibraryCanUnpin?: boolean;');
    expect(patched).toContain('_libraryDrop.canUnpin = props.puukLibraryCanUnpin;');
    expect(spec).toContain('onPuukLibraryDrag?: DirectEventHandler');
    expect(patched).toContain('emitter->onPuukLibraryDrag(');
    expect(patched).toContain('[self updateLibraryDrag:newViewProps];');
    expect(patched).toContain('[_libraryDrop detach];');
    expect(spec).toContain('puukPreview?: {');
    expect(patched).toContain('#import "PuukMenuPreview.h"');
    expect(patched).toContain('PuukCreateMenuPreview(');
    expect(patched).toContain('[weakRow rowPreviewForWidth:width]');
    expect(
      fs.readFileSync(path.join(path.dirname(fabricFile), 'PuukMenuPreview.h')),
    ).toEqual(
      fs.readFileSync(path.join(rootDir, 'scripts', 'PuukMenuPreview.h')),
    );
    expect(spec).not.toContain('puukTrackMenu');
    expect(patched).not.toContain('_rowContextMenuInteraction');
    expect(patched).not.toContain('puukTrackMenu');
    expect(patched).toContain('updateRowContextMenu:newViewProps.shouldOpenOnLongPress dragURL:url');
    expect(patched).toContain('[[PuukEntityContextMenu alloc] initWithSource:self');
    expect(patched).toContain('_entityMenu.dragURL = url;');
    expect(patched).toContain('[_entityMenu detach];');
    expect(patched).toContain('BOOL active = !_entityMenu && !_libraryDrop;');
    expect(patched).toContain('_view.userInteractionEnabled = active;');
    expect(patched).toContain('_view.isAccessibilityElement = active;');
    expect(patched).toContain('_view.accessibilityElementsHidden = !active;');
    expect(patched).toMatch(/updateLibraryDrag:newViewProps\];\s*\[self updateMenuButton\];/);
    expect(patched).toMatch(/updateMenuButton\];\s*\[super prepareForRecycle\];/);
    for (const file of ['PuukEntityContextMenu.h', 'PuukEntityContextMenu.m', 'PuukLibraryDrop.h', 'PuukLibraryDrop.m']) {
      expect(fs.readFileSync(path.join(path.dirname(fabricFile), file))).toEqual(
        fs.readFileSync(path.join(rootDir, 'scripts', file)),
      );
    }
    const nativeDir = path.dirname(fabricFile);
    expect(fs.existsSync(path.join(nativeDir, 'PuukHoldMenu.mm'))).toBe(false);
    const entityMenu = fs.readFileSync(path.join(nativeDir, 'PuukEntityContextMenu.m'), 'utf8');
    expect(entityMenu).toContain('[source addInteraction:_menuInteraction]');
    expect(entityMenu).toContain('[_source addInteraction:_dragInteraction]');
    expect(entityMenu).toContain('NSItemProviderRepresentationVisibilityOwnProcess');
    expect(entityMenu).toContain('sessionIsRestrictedToDraggingApplication:');
    const drop = fs.readFileSync(path.join(nativeDir, 'PuukLibraryDrop.m'), 'utf8');
    expect(drop).toContain('session.localDragSession.localContext');
    expect(drop).toContain('drag.owner == self');
    expect(drop).toContain('point.y < bottom && (inGrid || _canUnpin)');
    expect(drop).toContain('UIDropOperationCancel');
    expect(drop).toContain('performDrop:');
    expect(entityMenu).toContain('PuukPreviewMaxWidth = 360');
    expect(entityMenu).toContain('PuukPreviewHorizontalInset = 16');
    expect(entityMenu).toContain('previewProvider:nil');
    expect(entityMenu).toContain('highlightPreviewForItemWithIdentifier:');
    expect(entityMenu).toContain('[window insertSubview:snapshot atIndex:0]');
    expect(entityMenu).toContain('[[UITargetedPreview alloc] initWithView:snapshot');
    expect(entityMenu).toContain('[snapshot removeFromSuperview]');
    expect(entityMenu).toContain('dismissalPreviewForItemWithIdentifier:');
    expect(entityMenu).toContain('previewForCancellingItem:');
    expect(entityMenu).toContain('previewCenterForSize:defaultPreview.size');
    expect(entityMenu).toContain('rowCenterInWindow:');
    expect(entityMenu).not.toContain('_dragInteraction.enabled = NO');
    expect(entityMenu).not.toContain('UITableView');
  });

  test('keeps each callback installed once without retaining either menu owner', () => {
    const ios = path.dirname(targetFile);
    const buttonFile = path.join(ios, 'Shared', 'MenuViewImplementation.swift');
    const fabricFile = path.join(ios, 'NewArch', 'MenuView.mm');
    execSync(`node "${patchScriptPath}"`, { stdio: 'pipe' });
    const button = fs.readFileSync(buttonFile, 'utf8');
    const fabric = fs.readFileSync(fabricFile, 'utf8');
    execSync(`node "${patchScriptPath}"`, { stdio: 'pipe' });
    expect(fs.readFileSync(buttonFile, 'utf8')).toBe(button);
    expect(fs.readFileSync(fabricFile, 'utf8')).toBe(fabric);

    expect(button).toContain('createUIMenuElement({ [weak self] action in self?.sendButtonAction(action) })');
    expect(button).not.toContain('self.sendButtonAction(action)');
    expect(fabric.match(/__weak MenuView \*weakMenu = self;/g)).toHaveLength(1);
    for (const selector of ['onPressAction:eventString', 'onOpenMenu', 'onCloseMenu']) {
      expect(fabric.split(`[weakMenu ${selector}]`)).toHaveLength(2);
      expect(fabric).not.toContain(`[self ${selector}]`);
    }
    expect(fabric).not.toMatch(/_view\.on(PressAction|OpenMenu|CloseMenu)\s*=\s*nil/);
  });

  test('keeps the preview card out of the initial highlight until the menu opens', () => {
    const source = fs.readFileSync(
      path.join(rootDir, 'scripts', 'PuukEntityContextMenu.m'),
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

// Fabric renders React children beside the UIButton that owns the UIMenu actions.
- (UIViewController *)rowPreviewForWidth:(CGFloat)width
{
    const auto &props = *std::static_pointer_cast<MenuViewProps const>(_props);
    const auto &preview = props.puukPreview;
    if (preview.title.empty()) return nil;
    return PuukCreateMenuPreview(@(preview.title.c_str()), @(preview.subtitle.c_str()),
                                 @(preview.detail.c_str()), @(preview.symbol.c_str()),
                                 PuukFindMenuArtwork(self), width);
}

- (void)updateRowContextMenu:(BOOL)enabled dragURL:(NSURL *)url
{
    if (!enabled) {
        [_entityMenu detach];
        _entityMenu = nil;
    } else {
        if (!_entityMenu) {
            __weak MenuView *weakRow = self;
            _entityMenu = [[PuukEntityContextMenu alloc] initWithSource:self button:(UIButton *)_view
                preview:^UIViewController *(CGFloat width) { return [weakRow rowPreviewForWidth:width]; }
                opened:^{ [weakRow onOpenMenu]; } closed:^{ [weakRow onCloseMenu]; }];
        }
        _entityMenu.dragURL = url;
    }
    _view.userInteractionEnabled = !enabled;
    self.overrideUserInterfaceStyle = enabled ? _view.overrideUserInterfaceStyle : UIUserInterfaceStyleUnspecified;
}

- (void)updateLibraryDrag:(const MenuViewProps &)props
{
    const auto &key = props.puukLibraryKey;
    _entityMenu.libraryKey = key.empty() ? nil : @(key.c_str());
    if (!props.puukLibraryViewport) {
        [_libraryDrop detach];
        _libraryDrop = nil;
        return;
    }
    // A viewport is a passive container, never the menu button for its children.
    _view.userInteractionEnabled = NO;
    _view.accessibilityElementsHidden = YES;
    if (!_libraryDrop) {
        __weak MenuView *weakRow = self;
        _libraryDrop = [[PuukLibraryDrop alloc] initWithView:self
            notify:^(NSString *phase, NSString *itemKey, CGPoint point) {
                MenuView *row = weakRow;
                if (!row) return;
                const auto emitter = [row getEventEmitter];
                if (!emitter) return;
                emitter->onPuukLibraryDrag(MenuViewEventEmitter::OnPuukLibraryDrag{
                    .phase = phase.UTF8String, .itemKey = itemKey.UTF8String, .x = point.x, .y = point.y
                });
            }];
    }
    NSMutableArray<NSNumber *> *ends = [NSMutableArray arrayWithCapacity:props.puukLibraryRows.size()];
    for (auto end : props.puukLibraryRows) [ends addObject:@(end)];
    _libraryDrop.rowEnds = ends;
    _libraryDrop.bottomInset = props.puukLibraryBottomInset;
}

- (void)prepareForRecycle
{
    [_libraryDrop detach];
    _libraryDrop = nil;
    _view.accessibilityElementsHidden = NO;
    [self updateRowContextMenu:NO dragURL:nil];
    [super prepareForRecycle];
}

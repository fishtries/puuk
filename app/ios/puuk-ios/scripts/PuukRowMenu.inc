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

- (void)prepareForRecycle
{
    [self updateRowContextMenu:NO dragURL:nil];
    [super prepareForRecycle];
}

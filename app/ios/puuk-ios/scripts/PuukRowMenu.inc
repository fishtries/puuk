// Fabric renders React children beside the UIButton that owns the UIMenu actions.
- (UIContextMenuContentPreviewProvider)rowPreviewProviderForWidth:(CGFloat)width
{
    const auto &props = *std::static_pointer_cast<MenuViewProps const>(_props);
    const auto &preview = props.puukPreview;
    if (preview.title.empty()) return nil;
    NSString *title = @(preview.title.c_str());
    NSString *subtitle = @(preview.subtitle.c_str());
    NSString *detail = @(preview.detail.c_str());
    NSString *symbol = @(preview.symbol.c_str());
    UIImage *artwork = PuukFindMenuArtwork(self);
    return ^UIViewController *{
        return PuukCreateMenuPreview(title, subtitle, detail, symbol, artwork, width);
    };
}

- (void)updateRowContextMenu:(BOOL)enabled trackMenu:(BOOL)trackMenu dragURL:(NSURL *)url
{
    // Track sources share the initial touch between two UIKit interactions.
    if ((!enabled || trackMenu) && _rowContextMenuInteraction) {
        [self removeInteraction:_rowContextMenuInteraction];
        _rowContextMenuInteraction = nil;
    }
    if ((!enabled || !trackMenu) && _trackMenu) {
        [_trackMenu detach];
        _trackMenu = nil;
    }
    if (enabled && trackMenu) {
        if (!_trackMenu) {
            __weak MenuView *weakRow = self;
            _trackMenu = [[PuukTrackContextMenu alloc] initWithSource:self button:(UIButton *)_view
                preview:^UIViewController *(CGFloat width) {
                    UIContextMenuContentPreviewProvider provider = [weakRow rowPreviewProviderForWidth:width];
                    return provider ? provider() : nil;
                }
                opened:^{ [weakRow onOpenMenu]; } closed:^{ [weakRow onCloseMenu]; }];
        }
        _trackMenu.dragURL = url;
    } else if (enabled && !_rowContextMenuInteraction) {
        _rowContextMenuInteraction = [[UIContextMenuInteraction alloc] initWithDelegate:self];
        [self addInteraction:_rowContextMenuInteraction];
    }
    _view.userInteractionEnabled = !enabled;
    self.overrideUserInterfaceStyle = enabled ? _view.overrideUserInterfaceStyle : UIUserInterfaceStyleUnspecified;
}

- (void)prepareForRecycle
{
    [self updateRowContextMenu:NO trackMenu:NO dragURL:nil];
    [super prepareForRecycle];
}

- (UIContextMenuConfiguration *)contextMenuInteraction:(UIContextMenuInteraction *)interaction
                      configurationForMenuAtLocation:(CGPoint)location
{
    if (@available(iOS 14.0, *)) {
        UIMenu *menu = ((UIButton *)_view).menu;
        if (menu.children.count) {
            CGFloat available = self.window
                ? CGRectGetWidth(UIEdgeInsetsInsetRect(self.window.bounds, self.window.safeAreaInsets))
                : 360;
            CGFloat width = MIN(360, MAX(1, available - 32));
            return [UIContextMenuConfiguration configurationWithIdentifier:nil
                                                           previewProvider:[self rowPreviewProviderForWidth:width]
                                                            actionProvider:^UIMenu *(NSArray<UIMenuElement *> *suggestedActions) {
                return menu;
            }];
        }
    }
    return nil;
}

- (void)contextMenuInteraction:(UIContextMenuInteraction *)interaction
            willDisplayMenuForConfiguration:(UIContextMenuConfiguration *)configuration
                                     animator:(id<UIContextMenuInteractionAnimating>)animator
{
    [self onOpenMenu];
}

- (void)contextMenuInteraction:(UIContextMenuInteraction *)interaction
       willEndForConfiguration:(UIContextMenuConfiguration *)configuration
                       animator:(id<UIContextMenuInteractionAnimating>)animator
{
    [self onCloseMenu];
}

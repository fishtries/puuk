#import "PuukLibraryDrop.h"

// Only UIKit's in-process drag session knows the collection key and its owner.
// The item provider is reserved for a public share link, when one exists.
@interface PuukLibraryDrag : NSObject
@property (nonatomic, weak) PuukLibraryDrop *owner;
@property (nonatomic, weak) UIScrollView *list;
@property (nonatomic, copy) NSString *key;
@end

@implementation PuukLibraryDrag
@end

@implementation PuukLibraryDrop {
    UIDropInteraction *_drop;
    void (^_notify)(NSString *, NSString *, CGPoint);
    __weak PuukLibraryDrag *_current;
    NSInteger _lastSlot;
}

- (instancetype)initWithView:(UIView *)view
                      notify:(void (^)(NSString *, NSString *, CGPoint))notify
{
    if ((self = [super init])) {
        _notify = [notify copy];
        _drop = [[UIDropInteraction alloc] initWithDelegate:self];
        [view addInteraction:_drop];
    }
    return self;
}

- (void)detach
{
    [_drop.view removeInteraction:_drop];
    _current = nil;
    _drop = nil;
}

+ (BOOL)prepareSession:(id<UIDragSession>)session from:(UIView *)source key:(NSString *)key
{
    UIScrollView *list = nil;
    for (UIView *view = source.superview; view; view = view.superview) {
        if ([view isKindOfClass:UIScrollView.class]) list = (UIScrollView *)view;
        for (id<UIInteraction> interaction in view.interactions) {
            if (![interaction isKindOfClass:UIDropInteraction.class]) continue;
            id delegate = ((UIDropInteraction *)interaction).delegate;
            if (![delegate isKindOfClass:PuukLibraryDrop.class]) continue;
            PuukLibraryDrag *drag = [PuukLibraryDrag new];
            drag.key = key;
            drag.owner = delegate;
            drag.list = list;
            session.localContext = drag;
            return YES;
        }
    }
    return NO;
}

- (PuukLibraryDrag *)dragForSession:(id<UIDropSession>)session
{
    PuukLibraryDrag *drag = session.localDragSession.localContext;
    return [drag isKindOfClass:PuukLibraryDrag.class] && drag.owner == self ? drag : nil;
}

- (BOOL)dropInteraction:(UIDropInteraction *)interaction canHandleSession:(id<UIDropSession>)session
{
    return interaction == _drop && session.items.count == 1 && [self dragForSession:session] != nil;
}

- (void)dropInteraction:(UIDropInteraction *)interaction sessionDidEnter:(id<UIDropSession>)session
{
    PuukLibraryDrag *drag = [self dragForSession:session];
    if (!drag || _current == drag) return;
    _current = drag;
    _lastSlot = NSNotFound;
    _notify(@"begin", drag.key, [session locationInView:interaction.view]);
}

- (UIDropProposal *)dropInteraction:(UIDropInteraction *)interaction sessionDidUpdate:(id<UIDropSession>)session
{
    PuukLibraryDrag *drag = [self dragForSession:session];
    if (!drag || drag != _current || session.items.count != 1) {
        return [[UIDropProposal alloc] initWithDropOperation:UIDropOperationCancel];
    }
    CGPoint point = [session locationInView:interaction.view];
    CGFloat y = point.y + drag.list.contentOffset.y;
    NSInteger row = 0;
    while (row < (NSInteger)_rowEnds.count && y > _rowEnds[row].doubleValue) row++;
    // The measured boundaries arrive with the first React preview. JS always
    // checks the final coordinates again before persisting an order.
    CGRect bounds = interaction.view.bounds;
    CGFloat bottom = CGRectGetMaxY(bounds) - _bottomInset;
    BOOL inGrid = !_rowEnds.count || row < (NSInteger)_rowEnds.count;
    BOOL inside = CGRectContainsPoint(bounds, point) && point.y < bottom && (inGrid || _canUnpin);
    NSInteger slot = inGrid ? row * 2 + (point.x >= CGRectGetMidX(bounds)) : -1;
    BOOL edge = point.y < 48 || point.y > bottom - 48;
    if (edge || slot != _lastSlot) {
        _lastSlot = edge ? NSNotFound : slot;
        _notify(@"move", drag.key, point);
    }
    UIDropOperation operation = session.allowsMoveOperation ? UIDropOperationMove : UIDropOperationCopy;
    return [[UIDropProposal alloc] initWithDropOperation:inside ? operation : UIDropOperationCancel];
}

- (void)dropInteraction:(UIDropInteraction *)interaction performDrop:(id<UIDropSession>)session
{
    PuukLibraryDrag *drag = [self dragForSession:session];
    if (!drag || drag != _current || session.items.count != 1) return;
    _current = nil;
    _notify(@"drop", drag.key, [session locationInView:interaction.view]);
}

- (void)dropInteraction:(UIDropInteraction *)interaction sessionDidExit:(id<UIDropSession>)session
{
    PuukLibraryDrag *drag = [self dragForSession:session];
    if (!drag || drag != _current) return;
    _current = nil;
    _notify(@"cancel", drag.key, CGPointZero);
}

- (void)dropInteraction:(UIDropInteraction *)interaction sessionDidEnd:(id<UIDropSession>)session
{
    [self dropInteraction:interaction sessionDidExit:session];
}
@end

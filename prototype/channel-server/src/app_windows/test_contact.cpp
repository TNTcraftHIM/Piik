#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <cstdio>
#include <cstdlib>
#include <cwchar>

// On an isolated desktop, pass the restored Piik HWND, empty caption screen X/Y,
// and touch or pen. The running application processes its normal IPC event loop.
int wmain(int argc, wchar_t** argv) {
    const wchar_t* isolated = _wgetenv(L"PIIK_ISOLATED_WINDOWS_DESKTOP");
    if (argc != 5 || !isolated || wcscmp(isolated,L"1")) return 2;
    HWND window = reinterpret_cast<HWND>(wcstoull(argv[1], nullptr, 0));
    POINT start{_wtoi(argv[2]), _wtoi(argv[3])};
    const bool pen = !wcscmp(argv[4], L"pen");
    if (!pen && wcscmp(argv[4],L"touch")) return 2;
    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
    RECT before{}, during{};
    if (GetForegroundWindow()!=window || IsZoomed(window) ||
        GetAncestor(WindowFromPoint(start),GA_ROOT)!=window || !GetWindowRect(window,&before)) return 3;
    const auto kind = pen ? PT_PEN : PT_TOUCH;
    auto device = pen ? CreateSyntheticPointerDevice(kind,1,POINTER_FEEDBACK_NONE) : nullptr;
    if (pen ? !device : !InitializeTouchInjection(1,TOUCH_FEEDBACK_NONE)) return 4;
    POINT current=start;
    auto inject = [&](POINT point, POINTER_FLAGS flags) {
        POINTER_TYPE_INFO frame{};
        frame.type=kind;
        auto& info=pen ? frame.penInfo.pointerInfo : frame.touchInfo.pointerInfo;
        info.pointerType=kind;
        info.pointerId=1;
        info.ptPixelLocation=point;
        info.pointerFlags=flags;
        if (!pen) {
            frame.touchInfo.touchMask=TOUCH_MASK_CONTACTAREA;
            frame.touchInfo.rcContact={point.x-2,point.y-2,point.x+2,point.y+2};
        }
        for (int attempt=0; attempt<20; ++attempt) {
            if (pen ? InjectSyntheticPointerInput(device,&frame,1) : InjectTouchInput(1,&frame.touchInfo)) return true;
            if (GetLastError()!=ERROR_NOT_READY) break;
            Sleep(2);
        }
        std::fprintf(stderr,"injection error %lu\n",GetLastError());
        return false;
    };
    const DWORD contact=POINTER_FLAG_INRANGE|POINTER_FLAG_INCONTACT;
    bool down=inject(start,contact|POINTER_FLAG_DOWN);
    bool ok=down;
    for (int step=1; ok && step<=10; ++step) {
        Sleep(25);
        POINT next{start.x+step*10,start.y};
        ok=inject(next,contact|POINTER_FLAG_UPDATE);
        if (ok) current=next;
    }
    bool tracked=false;
    for (int i=0; ok && i<20; ++i) {
        if (!GetWindowRect(window,&during)) break;
        if (during.left-before.left>=70 && during.left-before.left<=120 &&
            abs(during.top-before.top)<=10 && during.right-during.left==before.right-before.left &&
            during.bottom-during.top==before.bottom-before.top) { tracked=true; break; }
        Sleep(10);
    }
    bool released=!down || inject(current,POINTER_FLAG_UP);
    if (device) DestroySyntheticPointerDevice(device);
    if (!tracked || !released) PostMessageW(window,WM_CANCELMODE,0,0);
    std::printf("held delta=(%ld,%ld), tracked=%d, released=%d\n",during.left-before.left,during.top-before.top,tracked,released);
    return ok && tracked && released ? 0 : 1;
}

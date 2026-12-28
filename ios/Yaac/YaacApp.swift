import SwiftUI

/*
 * The iPhone app: a list of yaac servers, and the selected one's webapp
 * full screen (ios/README.md). The webapp always comes from the server, so
 * the app never needs an update when the SPA changes.
 */

@main
struct YaacApp: App {
  @State private var store = ServerStore()

  var body: some Scene {
    WindowGroup {
      RootView(store: store)
        .onOpenURL { store.offer($0.absoluteString) }
    }
  }
}

/**
 * The connected server's page, or the server list when there is none. Over
 * a connected page the list is a sheet, so closing it uncovers the page as it
 * was, sockets and scroll position included. A server being switched to
 * loads its page behind all that, and becomes the connected one once the
 * page has something to show (`ServerStore.opening`).
 */
struct RootView: View {
  @Bindable var store: ServerStore

  var body: some View {
    ZStack {
      Color(uiColor: .yaacShell).ignoresSafeArea()
      // Keyed by origin, so the page that loaded behind is the one shown.
      ForEach([store.opening, store.connected].compactMap { $0 }, id: \.self) { origin in
        WebView(origin: origin, store: store).ignoresSafeArea()
      }
      if store.launching {
        ProgressView()
      } else if store.connected == nil {
        ServersView(store: store)
      }
    }
    .fullScreenCover(item: $store.preview) { preview in
      if let origin = store.connected {
        PreviewView(origin: origin, preview: preview) { store.preview = nil }
      }
    }
    .sheet(isPresented: $store.showingServers) {
      ServersView(store: store)
    }
    .preferredColorScheme(store.theme.colorScheme)
    .task { await store.launch() }
  }
}

extension Theme? {
  /// What the app forces; nil follows the phone.
  var colorScheme: ColorScheme? {
    switch self {
    case .light: return .light
    case .dark: return .dark
    case .system, nil: return nil
    }
  }
}

extension UIColor {
  /// The webapp's own background (`--bg-shell` in the frontend's tokens.css),
  /// so its page appears on the colour it is drawn on.
  static let yaacShell = UIColor { traits in
    traits.userInterfaceStyle == .dark
      ? UIColor(red: 0x18 / 255, green: 0x18 / 255, blue: 0x1B / 255, alpha: 1)
      : UIColor(red: 0xF6 / 255, green: 0xF6 / 255, blue: 0xF5 / 255, alpha: 1)
  }
}

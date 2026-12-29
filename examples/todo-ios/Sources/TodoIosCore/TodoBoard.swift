import Foundation
import KizunaSync

/// Bucketless `todos` config; server RLS, not a communal-board rule, determines
/// which rows a configured remote can expose.
public enum TodoBoard {
  public static let table = "todos"
  public static let titleMaxLength = 50

  /// Caps `title` at `titleMaxLength` characters, so the add form's draft
  /// never grows past what the server's check constraint accepts.
  public static func clampedTitle(_ title: String) -> String {
    title.count > titleMaxLength ? String(title.prefix(titleMaxLength)) : title
  }

  /**
   * The packaged engine needs a remote even for local reads. The device-only
   * board never starts a scheduler and keeps its outbox in a separate file.
   */
  public static func appConfig(
    clientId: String,
    databasePath: String,
    supabaseURL: String,
    publishableKey: String,
    accessToken: String
  ) -> (config: KizunaSyncClientConfig, localOnly: Bool) {
    let localOnly = supabaseURL.isEmpty && publishableKey.isEmpty && accessToken.isEmpty
    let config = clientConfig(
      clientId: clientId,
      databasePath: localOnly ? databasePath + ".local" : databasePath,
      supabaseURL: localOnly ? "https://127.0.0.1:1" : supabaseURL,
      publishableKey: localOnly ? "pub-xxx" : publishableKey,
      accessToken: accessToken.isEmpty ? nil : accessToken
    )
    return (config, localOnly)
  }

  /// `clientId` is the device identity the server registers, so it is a uuid;
  /// passing nil mints one for this run.
  public static func clientConfig(
    clientId: String? = nil,
    databasePath: String,
    supabaseURL: String?,
    publishableKey: String?,
    accessToken: String?
  ) -> KizunaSyncClientConfig {
    var remote: KizunaSyncRemoteConfig?
    if let supabaseURL, let publishableKey, !supabaseURL.isEmpty, !publishableKey.isEmpty {
      remote = KizunaSyncRemoteConfig(
        url: supabaseURL,
        publishableKey: publishableKey,
        accessToken: accessToken
      )
    }
    return KizunaSyncClientConfig(
      clientId: clientId,
      tables: [table: KizunaSyncTableConfig()],
      databasePath: databasePath,
      remote: remote
    )
  }
}

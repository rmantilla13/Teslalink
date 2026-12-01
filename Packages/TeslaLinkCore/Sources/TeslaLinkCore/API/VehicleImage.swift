import Foundation

/// The images of the car, best first (a port of the web's `web/src/ui/vehiclePhotos.ts`, which is
/// the reference; the URLs built here match it byte for byte):
///  1. Tesla's configurator render of the car in its own paint, and on the older designs its own
///     wheels (the "builder image", `builderImage(for:vin:)`), for every Model 3 and Model Y once
///     the car has reported its paint.
///  2. A photo of its model and generation (`photo(for:vin:)`), openly licensed from Wikimedia
///     Commons, background removed, facing left, 1000 px wide WebP. The files are
///     `web/public/vehicles/<key>.webp`, also served by the TeslaLink site at `/vehicles/<key>.webp`.
///     `VehiclePhoto.all` is the record of where each came from, for the credits in Settings.
///  3. The drawn render, for anything else and whenever an image fails to load (that one is the
///     app's own view, so it isn't listed here).
public enum VehicleImage {
    // MARK: Choosing

    /// One image the app can show for a car.
    public enum Choice: Sendable, Equatable {
        case builder(BuilderImage)
        case photo(VehiclePhoto)
    }

    /// The images for a car, best first: the builder image, then the photo. Show the first one
    /// that loads; when none does (or the list is empty), show the drawn car.
    public static func choices(for config: VehicleConfig?, vin: String) -> [Choice] {
        var list: [Choice] = []
        if let b = builderImage(for: config, vin: vin) { list.append(.builder(b)) }
        if let p = photo(for: config, vin: vin) { list.append(.photo(p)) }
        return list
    }

    /// The car's model line: the config's, or the VIN's 4th character when the config doesn't say.
    static func modelLine(_ config: VehicleConfig?, vin: String) -> VehicleModel {
        if let config, config.model != .unknown { return config.model }
        return VehicleModel(vin: vin)
    }

    // MARK: Model year and design generation

    /// VIN position 10 is the model year. The letters skip I, O, Q, U and Z (and 0 is never used),
    /// so the year is a lookup, not character arithmetic: A = 2010 … R = 2024, S = 2025, T = 2026.
    private static let yearLetters = Array("ABCDEFGHJKLMNPRSTVWXY".utf16)

    /// The model year from the 10th VIN character, or nil when it isn't a 2010–2030 code or the
    /// VIN isn't 17 characters.
    public static func modelYear(fromVIN vin: String) -> Int? {
        guard vin.utf16.count == 17 else { return nil }
        let chars = Array(vin.uppercased().utf16)
        guard chars.count > 9, let i = yearLetters.firstIndex(of: chars[9]) else { return nil }
        return 2010 + i
    }

    /// The two lines the configurator can draw, and whose design changed (Model 3 for 2024, Model Y
    /// for 2025).
    enum Line: Sendable { case model3, modelY }

    // Wheel names tell the generations apart better than the model year, which overlaps by market
    // (a Shanghai-built Model 3 of model year 2023 can already be the 2024 design). The older names
    // come from the Fleet API's vehicle_config.wheel_type. Of the newer ones only Glider18 (a 2024
    // Model 3) has been seen in a real response; the rest (Photon, Nova, Warp, Aperture, Crossflow,
    // Helix) are the wheels' public names, so the model year still decides when nothing matches.
    // Matched case-insensitively anywhere in the name.
    private static func newerWheels(_ line: Line) -> [String] {
        switch line {
        case .model3: ["glider", "photon", "nova", "warp"]
        case .modelY: ["aperture", "crossflow", "helix"]
        }
    }

    private static func olderWheels(_ line: Line) -> [String] {
        switch line {
        case .model3: ["pinwheel", "aero", "stiletto", "sport", "uberturbine"]
        case .modelY: ["gemini", "apollo", "induction", "uberturbine"]
        }
    }

    /// First model year of the current design. Model Y's 2025 also covers some late older-design
    /// cars, but most 2025 cars are the new design.
    private static func newerFrom(_ line: Line) -> Int {
        switch line {
        case .model3: 2024
        case .modelY: 2025
        }
    }

    private static func matches(_ wheel: String, _ names: [String]) -> Bool {
        let w = wheel.lowercased()
        return names.contains { w.contains($0) }
    }

    /// Whether the car is the current design: the wheels say so when they're recognised, otherwise
    /// the model year; no year (an unreadable VIN) means the current design.
    static func isCurrentDesign(_ line: Line, wheelType: String?, vin: String) -> Bool {
        if let wheel = wheelType, !wheel.isEmpty {
            if matches(wheel, newerWheels(line)) { return true }
            if matches(wheel, olderWheels(line)) { return false }
        }
        guard let year = modelYear(fromVIN: vin) else { return true }
        return year >= newerFrom(line)
    }

    // MARK: Photos

    /// The photo for a car, or nil when there's none for its model (the drawn car is shown then).
    public static func photo(for config: VehicleConfig?, vin: String) -> VehiclePhoto? {
        switch modelLine(config, vin: vin) {
        case .modelS: .modelS
        case .modelX: .modelX
        case .cybertruck: .cybertruck
        case .model3: isCurrentDesign(.model3, wheelType: config?.wheelType, vin: vin) ? .model3 : .model3Legacy
        case .modelY: isCurrentDesign(.modelY, wheelType: config?.wheelType, vin: vin) ? .modelY : .modelYLegacy
        case .unknown: nil
        }
    }

    // MARK: Builder images

    /// Tesla's configurator render of a car.
    public struct BuilderImage: Sendable, Equatable {
        /// Where the car sits in the render, as fractions of its width and height, so the stage can
        /// crop the empty margins.
        public struct Crop: Sendable, Equatable {
            public let x: Double
            public let y: Double
            public let width: Double
            public let height: Double

            public init(x: Double, y: Double, width: Double, height: Double) {
                self.x = x
                self.y = y
                self.width = width
                self.height = height
            }
        }

        /// The render's size in pixels (transparent background).
        public static let renderWidth = 720.0
        public static let renderHeight = 405.0

        public let url: URL
        public let crop: Crop

        /// Width over height of the cropped car: the frame to show it in.
        public var aspectRatio: Double {
            (crop.width * Self.renderWidth) / (crop.height * Self.renderHeight)
        }

        public init(url: URL, crop: Crop) {
            self.url = url
            self.crop = crop
        }
    }

    static let compositor = "https://static-assets.tesla.com/configurator/compositor"

    /// The older designs: the wheels the configurator draws, base wheel first. It draws a wheel it
    /// doesn't know as no wheel at all, so anything else gets the base wheel.
    private static func legacyWheels(_ line: Line) -> [String] {
        switch line {
        case .model3: ["W38B", "W39B", "W32P"]
        case .modelY: ["WY19B", "WY20P", "WY21P"]
        }
    }

    static let legacyCrop = BuilderImage.Crop(x: 0.05, y: 0.22, width: 0.89, height: 0.57)
    static let currentCrop = BuilderImage.Crop(x: 0.21, y: 0.24, width: 0.59, height: 0.48)

    /// The current designs, as tesla.com's design studio asks for them (2026-11-30): a trim and an
    /// interior are required, so these use the standard trim's body and the black interior (barely
    /// visible from outside). Only the standard 18-inch wheels' codes are known; other wheels get them.
    private struct Current {
        let trim: String
        let interior: String
        let view: String
        /// Wheel names (matched case-insensitively anywhere in the name) and their codes; the first is the default.
        let wheels: [(names: [String], code: String)]
    }

    private static func current(_ line: Line) -> Current {
        switch line {
        // The Fleet API calls the 2024 Model 3's 18-inch wheel "Glider18" (seen 2026-11-30); tesla.com calls it Photon.
        case .model3: Current(trim: "MT367", interior: "IBB8", view: "STUD_FRONT34", wheels: [(["glider", "photon"], "W38C")])
        case .modelY: Current(trim: "MTY97", interior: "IBB6", view: "FRONT34", wheels: [(["aperture"], "WY18P")])
        }
    }

    private static func compositorCode(_ line: Line) -> String {
        switch line {
        case .model3: "m3"
        case .modelY: "my"
        }
    }

    /// The compositor URL, its query serialised as a browser's URLSearchParams does it
    /// (`$` → `%24`, `,` → `%2C`), so it matches the web's URL exactly.
    static func compositorURL(_ line: Line, options: [String], view: String) -> URL? {
        let query: [(String, String)] = [
            ("context", "design_studio_2"),
            ("options", options.map { "$" + $0 }.joined(separator: ",")),
            ("view", view),
            ("model", compositorCode(line)),
            ("size", "800"),
            ("bkba_opt", "1"),
        ]
        let q = query.map { formEncode($0.0) + "=" + formEncode($0.1) }.joined(separator: "&")
        return URL(string: compositor + "?" + q)
    }

    /// Tesla's configurator render of the car in its own paint (the "builder image"), three-quarter
    /// view, 720 × 405 with a transparent background, for every Model 3 and Model Y; nil for other
    /// models, and while the car's reported colour (`exteriorColor`) is missing or unknown: a newly
    /// linked car reports it with its first full reading, and until then Tesla would draw a paint
    /// that isn't the car's. Paint and wheels come only from what the car reports, never from the
    /// option codes, which for a Model 3 or Y are often the same placeholder for every car (Solid
    /// Black, 19-inch wheels).
    /// The older designs render in their own wheels too; the current ones in the standard 18-inch
    /// wheels unless the code is known. The configurator draws the Model S as the 2012 car and the
    /// Model X without wheels, and has no Cybertruck, so those keep their photo.
    public static func builderImage(for config: VehicleConfig?, vin: String) -> BuilderImage? {
        let line: Line
        switch modelLine(config, vin: vin) {
        case .model3: line = .model3
        case .modelY: line = .modelY
        default: return nil
        }
        guard let paint = paintCode(config?.exteriorColor) else { return nil }
        let wheelName = config?.wheelType ?? ""
        if isCurrentDesign(line, wheelType: wheelName, vin: vin) {
            let c = current(line)
            let wheel = c.wheels.first { matches(wheelName, $0.names) }?.code ?? c.wheels[0].code
            return compositorURL(line, options: [c.trim, paint, wheel, c.interior], view: c.view)
                .map { BuilderImage(url: $0, crop: currentCrop) }
        }
        let known = wheelCode(wheelName)
        let wheels = legacyWheels(line)
        let wheel = known.flatMap { wheels.contains($0) ? $0 : nil } ?? wheels[0]
        return compositorURL(line, options: [paint, wheel], view: "STUD_3QTR")
            .map { BuilderImage(url: $0, crop: legacyCrop) }
    }

    // MARK: Paint and wheel codes

    static let paintCodes: [String: String] = [
        "solidblack": "PBSB", "obsidianblack": "PMBL", "pearlwhite": "PPSW", "deepblue": "PPSB",
        "midnightsilver": "PMNG", "redmulticoat": "PPMR", "silvermetallic": "PMSS", "stealthgrey": "PN01",
        "ultrared": "PR01", "quicksilver": "PN00", "midnightcherryred": "PR00", "marineblue": "PB02",
        "diamondblack": "PX02",
    ]

    /// Wheel names (as a prefix of the reported name, lower case) and their option codes, in order.
    static let wheelCodes: [(name: String, code: String)] = [
        ("pinwheel18", "W38B"), ("aero18", "W38B"), ("stiletto19", "W39B"), ("sportwheel19", "W39B"), ("stiletto20", "W32P"),
        ("photon18", "W18P"), ("nova19", "W19N"), ("gemini19", "WY19B"), ("apollo19", "WY19B"), ("induction20", "WY20P"),
        ("uberturbine21", "WY21P"), ("tempest19", "WT19"), ("arachnid21", "WT21"), ("cyberstream", "WX20"),
    ]

    /// The paint's option code from the reported colour name (`vehicle_config.exterior_color`),
    /// ignoring case and spaces; nil when it's missing or not one TeslaLink knows.
    public static func paintCode(_ name: String?) -> String? {
        name.flatMap { paintCodes[$0.lowercased().replacingOccurrences(of: " ", with: "")] }
    }

    /// The wheel's option code from the reported wheel name (`vehicle_config.wheel_type`).
    public static func wheelCode(_ name: String?) -> String? {
        guard let n = name?.lowercased(), !n.isEmpty else { return nil }
        return wheelCodes.first { n.hasPrefix($0.name) }?.code
    }

    // MARK: Encoding

    private static let hexDigits = Array("0123456789ABCDEF")

    /// application/x-www-form-urlencoded, as URLSearchParams serialises: only ASCII letters, digits
    /// and `*-._` stay as they are, a space becomes `+`, everything else is percent-encoded UTF-8.
    static func formEncode(_ s: String) -> String {
        percentEncode(s, keeping: "*-._", spaceAsPlus: true)
    }

    /// As JavaScript's encodeURI: letters, digits and `;,/?:@&=+$-_.!~*'()#` stay as they are.
    static func encodeURI(_ s: String) -> String {
        percentEncode(s, keeping: ";,/?:@&=+$-_.!~*'()#", spaceAsPlus: false)
    }

    private static func percentEncode(_ s: String, keeping: String, spaceAsPlus: Bool) -> String {
        let keep = Set(keeping.utf8)
        var out = ""
        for b in s.utf8 {
            let isAlnum = (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5A) || (b >= 0x61 && b <= 0x7A)
            if isAlnum || keep.contains(b) {
                out.unicodeScalars.append(Unicode.Scalar(b))
            } else if b == 0x20 && spaceAsPlus {
                out.append("+")
            } else {
                out.append("%")
                out.append(hexDigits[Int(b >> 4)])
                out.append(hexDigits[Int(b & 0x0F)])
            }
        }
        return out
    }

    // MARK: Legacy compositor URL

    /// Views for the legacy `url(for:view:size:)`.
    public enum View: String, Sendable, CaseIterable {
        case threeQuarter = "STUD_3QTR", side = "STUD_SIDE", front = "STUD_FRONT", rear = "STUD_REAR"
    }

    /// Legacy: a compositor URL from the option codes plus the reported paint and wheels, in any
    /// view. It draws the current Model 3 and Model Y as the old body, and the option codes are
    /// often a placeholder, so the app should use `builderImage(for:vin:)` and `photo(for:vin:)`
    /// instead. Kept only until the app has moved off it.
    public static func url(for config: VehicleConfig, view: View = .threeQuarter, size: Int = 1200) -> URL? {
        guard config.model != .unknown else { return nil }
        var options = config.optionCodes.filter { !$0.hasPrefix("P") && !$0.hasPrefix("W") }
        if let p = paintCode(config.exteriorColor) ?? config.optionCodes.first(where: { $0.count == 4 && $0.hasPrefix("P") }) { options.append(p) }
        if let w = wheelCode(config.wheelType) ?? config.optionCodes.first(where: { $0.hasPrefix("W") }) { options.append(w) }
        var c = URLComponents(string: compositor)!
        c.queryItems = [
            .init(name: "context", value: "design_studio_2"),
            .init(name: "options", value: options.map { "$" + $0 }.joined(separator: ",")),
            .init(name: "view", value: view.rawValue),
            .init(name: "model", value: config.model.compositorCode),
            .init(name: "size", value: String(size)),
            .init(name: "bkba_opt", value: "1"),
        ]
        return c.url
    }
}

// MARK: - Photos

/// A photo of a model and generation from Wikimedia Commons, with what its credit needs.
public struct VehiclePhoto: Sendable, Equatable, Identifiable {
    public enum License: String, Sendable, Equatable {
        case cc0 = "CC0"
        case ccBySA4 = "CC BY-SA 4.0"

        public var url: URL {
            switch self {
            case .cc0: URL(string: "https://creativecommons.org/publicdomain/zero/1.0/")!
            case .ccBySA4: URL(string: "https://creativecommons.org/licenses/by-sa/4.0/")!
            }
        }

        /// Whether the licence asks for the credit (author, source, licence and changes) to be shown.
        public var requiresAttribution: Bool { self != .cc0 }
    }

    /// File name without the extension: `web/public/vehicles/<key>.webp`, and the resource name
    /// when the app bundles it.
    public let key: String
    /// What it shows, e.g. "Model 3 (2017–2023)".
    public let label: String
    /// The file's size in pixels.
    public let width: Int
    public let height: Int
    /// The original's file name on Wikimedia Commons.
    public let title: String
    public let author: String
    public let license: License
    /// What was changed from the original (CC BY-SA asks for this; recorded for all).
    public let changes: String

    public var id: String { key }

    /// The original's page on Wikimedia Commons.
    public var source: URL {
        URL(string: "https://commons.wikimedia.org/wiki/File:" + VehicleImage.encodeURI(title.replacingOccurrences(of: " ", with: "_")))!
    }

    /// Where the TeslaLink site serves the file, relative to its origin.
    public var path: String { "/vehicles/\(key).webp" }

    /// The file on the TeslaLink site, e.g. `https://teslalink.vercel.app/vehicles/model-3.webp`.
    public func url(origin: URL) -> URL {
        URL(string: path, relativeTo: origin)!.absoluteURL
    }

    private static let cut = "Background removed, scaled to 1000 px wide, saved as WebP."

    public static let modelS = VehiclePhoto(key: "model-s", label: "Model S", width: 1000, height: 473,
                                            title: "22 Tesla Model S Plaid.jpg", author: "HJUdall", license: .cc0, changes: cut)
    public static let model3 = VehiclePhoto(key: "model-3", label: "Model 3 (2024 on)", width: 1000, height: 505,
                                            title: "24 Tesla Model 3 Long Range.jpg", author: "HJUdall", license: .cc0, changes: cut)
    public static let model3Legacy = VehiclePhoto(key: "model-3-2017", label: "Model 3 (2017–2023)", width: 1000, height: 506,
                                                  title: "22 Tesla Model 3 Long Range.jpg", author: "HJUdall", license: .cc0, changes: cut)
    public static let modelX = VehiclePhoto(
        key: "model-x", label: "Model X", width: 1000, height: 496, title: "Tesla Model X Plaid Shadow Grey 01.jpg", author: "Ethan Llamas",
        license: .ccBySA4,
        changes: "Background removed, mirrored to face left, scaled to 1000 px wide, saved as WebP. This adaptation is also licensed CC BY-SA 4.0.")
    public static let modelY = VehiclePhoto(key: "model-y", label: "Model Y (2025 on)", width: 1000, height: 559,
                                            title: "26 Tesla Model Y Long Range.jpg", author: "HJUdall", license: .cc0, changes: cut)
    public static let modelYLegacy = VehiclePhoto(key: "model-y-2020", label: "Model Y (2020–2024)", width: 1000, height: 567,
                                                  title: "23 Tesla Model Y Long Range.jpg", author: "HJUdall", license: .cc0, changes: cut)
    public static let cybertruck = VehiclePhoto(
        key: "cybertruck", label: "Cybertruck", width: 1000, height: 431, title: "2024 Tesla Cybertruck, front left, 07-27-2024.jpg",
        author: "Cutlass", license: .cc0, changes: "Background and ground shadow removed, scaled to 1000 px wide, saved as WebP.")

    /// Every photo, in the order the credits list them.
    public static let all: [VehiclePhoto] = [modelS, model3, model3Legacy, modelX, modelY, modelYLegacy, cybertruck]
}

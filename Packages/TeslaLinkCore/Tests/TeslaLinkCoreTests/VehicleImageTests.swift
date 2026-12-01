// The car images: Tesla configurator renders for every Model 3 and Model Y, the photo picker
// (model line, then generation by wheels and model year), and the photo table's agreement with the
// files and credits. A port of web/src/ui/vehiclePhotos.test.ts; the URLs must match the web's
// byte for byte, so the expected strings below were produced by the web's own builderImage.
// The VINs are made up (serial 000001, or the fixtures' test VIN).

import XCTest
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
@testable import TeslaLinkCore

final class VehicleImageTests: XCTestCase {
    /// A made-up VIN with no model letter (4th) or year code (10th) TeslaLink knows.
    let noYear = "AAAAAAAAA0A000001"
    /// The fixtures' test VIN: a Model 3 whose 10th character (5) isn't a year code.
    let testVIN = "5YJ30123456789ABC"

    private func cfg(_ model: VehicleModel, _ wheelType: String? = nil) -> VehicleConfig {
        VehicleConfig(model: model, wheelType: wheelType)
    }

    private func paint(_ exteriorColor: String?, _ model: VehicleModel, _ wheelType: String? = nil) -> VehicleConfig {
        VehicleConfig(model: model, exteriorColor: exteriorColor, wheelType: wheelType)
    }

    private func param(_ img: VehicleImage.BuilderImage?, _ key: String) -> String? {
        guard let img else { return nil }
        return URLComponents(url: img.url, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == key }?.value
    }

    private func options(_ img: VehicleImage.BuilderImage?) -> String? { param(img, "options") }

    // MARK: modelYear(fromVIN:)

    func testModelYearReadsPosition10ThroughTheLetterTable() {
        XCTAssertEqual(VehicleImage.modelYear(fromVIN: "5YJ3E1EA7KF000001"), 2019) // K
        XCTAssertEqual(VehicleImage.modelYear(fromVIN: "LRW3E7FS2RC000001"), 2024) // R (character arithmetic would say 2027)
        XCTAssertEqual(VehicleImage.modelYear(fromVIN: "7SAYGDEE5TF000001"), 2026) // T
        XCTAssertEqual(VehicleImage.modelYear(fromVIN: "5yjsa1e2xnf000001"), 2022) // lower case
    }

    func testModelYearIsNilOutside2010To2030OrForMalformedVINs() {
        XCTAssertNil(VehicleImage.modelYear(fromVIN: noYear)) // 0 is never a year code
        XCTAssertNil(VehicleImage.modelYear(fromVIN: "5YJ3E1EA781000001")) // 8: 2008 or 2038
        XCTAssertNil(VehicleImage.modelYear(fromVIN: "5YJ3E1EA7"))
        XCTAssertNil(VehicleImage.modelYear(fromVIN: testVIN))
        XCTAssertNil(VehicleImage.modelYear(fromVIN: ""))
        XCTAssertNil(VehicleImage.modelYear(fromVIN: "5YJYGDEE5MF0000012")) // 18 characters
    }

    // MARK: photo(for:vin:)

    func testPicksOnePhotoPerModelLine() {
        XCTAssertEqual(VehicleImage.photo(for: cfg(.modelS), vin: "5YJSA1E2XNF000001")?.key, "model-s")
        XCTAssertEqual(VehicleImage.photo(for: cfg(.modelX), vin: "5YJXCAE2XLF000001")?.key, "model-x")
        XCTAssertEqual(VehicleImage.photo(for: cfg(.cybertruck), vin: "7G2CEHED5RA000001")?.key, "cybertruck")
    }

    func testTellsModel3AndModelYGenerationsApartByWheelsThenModelYear() {
        XCTAssertEqual(VehicleImage.photo(for: cfg(.model3), vin: "5YJ3E1EA7KF000001")?.key, "model-3-2017") // 2019
        XCTAssertEqual(VehicleImage.photo(for: cfg(.model3), vin: "5YJ3E1EA7RF000001")?.key, "model-3") // 2024
        XCTAssertEqual(VehicleImage.photo(for: cfg(.model3, "Photon18"), vin: "LRW3E7FS2PC000001")?.key, "model-3") // a 2023 build on the new wheels
        XCTAssertEqual(VehicleImage.photo(for: cfg(.model3, "Pinwheel18"), vin: "5YJ3E1EA7RF000001")?.key, "model-3-2017") // a 2024 on the old ones
        XCTAssertEqual(VehicleImage.photo(for: cfg(.modelY), vin: "5YJYGDEE5MF000001")?.key, "model-y-2020") // 2021
        XCTAssertEqual(VehicleImage.photo(for: cfg(.modelY), vin: "7SAYGDEE5SF000001")?.key, "model-y") // 2025
        XCTAssertEqual(VehicleImage.photo(for: cfg(.modelY, "Crossflow19"), vin: "7SAYGDEE5RF000001")?.key, "model-y")
        XCTAssertEqual(VehicleImage.photo(for: cfg(.modelY, "Gemini19"), vin: noYear)?.key, "model-y-2020") // the wheels say which
        XCTAssertEqual(VehicleImage.photo(for: cfg(.model3), vin: noYear)?.key, "model-3") // no year, no wheels: the current design
    }

    func testPhotoFallsBackToTheVINsModelLineThenToNoPhoto() {
        XCTAssertEqual(VehicleImage.photo(for: nil, vin: "5YJXCAE2XLF000001")?.key, "model-x")
        XCTAssertEqual(VehicleImage.photo(for: cfg(.unknown), vin: "5YJSA1E2XNF000001")?.key, "model-s")
        XCTAssertNil(VehicleImage.photo(for: cfg(.unknown), vin: noYear))
    }

    // MARK: builderImage(for:vin:)

    func testRendersTheOlderModel3AndModelYInTheirPaintAndWheels() {
        let m3 = VehicleImage.builderImage(for: paint("DeepBlue", .model3, "Stiletto19"), vin: "5YJ3E1EA7KF000001") // 2019
        XCTAssertEqual(m3?.url.absoluteString, "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24PPSB%2C%24W39B&view=STUD_3QTR&model=m3&size=800&bkba_opt=1")
        XCTAssertEqual(options(VehicleImage.builderImage(for: paint("RedMulticoat", .modelY, "Induction20"), vin: "5YJYGDEE5MF000001")), "$PPMR,$WY20P") // 2021
    }

    func testGivesAnOlderCarsUnknownWheelTheBaseWheelSinceTeslaWouldDrawNone() {
        XCTAssertEqual(options(VehicleImage.builderImage(for: paint("PearlWhite", .model3, "PinwheelRefresh18"), vin: "5YJ3E1EA7KF000001")), "$PPSW,$W38B")
        XCTAssertEqual(options(VehicleImage.builderImage(for: paint("PearlWhite", .modelY), vin: "5YJYGDEE5MF000001")), "$PPSW,$WY19B")
        // The vehicle list's option codes don't choose the wheels: they're often a placeholder.
        var withCodes = paint("PearlWhite", .model3)
        withCodes.optionCodes = ["W39B"]
        XCTAssertEqual(options(VehicleImage.builderImage(for: withCodes, vin: "5YJ3E1EA7KF000001")), "$PPSW,$W38B")
    }

    func testRendersTheCurrentDesignsAsTeslasDesignStudioAsksForThem() {
        let m3 = VehicleImage.builderImage(for: paint("PearlWhite", .model3), vin: "LRW3E7FS2RC000001") // 2024
        XCTAssertEqual(options(m3), "$MT367,$PPSW,$W38C,$IBB8")
        XCTAssertEqual(param(m3, "view"), "STUD_FRONT34")
        let my = VehicleImage.builderImage(for: paint("DiamondBlack", .modelY, "Aperture18"), vin: "7SAYGDEE5SF000001") // 2025
        XCTAssertEqual(options(my), "$MTY97,$PX02,$WY18P,$IBB6")
        XCTAssertEqual(param(my, "view"), "FRONT34")
        // The wheel name can say it's the current design when the model year can't.
        XCTAssertEqual(options(VehicleImage.builderImage(for: paint("StealthGrey", .model3, "Photon18"), vin: "5YJ3E1EA7KF000001")), "$MT367,$PN01,$W38C,$IBB8")
        // The Fleet API's name for the 2024 Model 3's 18-inch wheel, seen on a real car.
        XCTAssertEqual(options(VehicleImage.builderImage(for: paint("UltraRed", .model3, "Glider18"), vin: "5YJ3E1EA7KF000001")), "$MT367,$PR01,$W38C,$IBB8")
        // Wheels it doesn't know a code for get the standard ones.
        XCTAssertEqual(options(VehicleImage.builderImage(for: paint("UltraRed", .modelY, "Helix20"), vin: "7SAYGDEE5SF000001")), "$MTY97,$PR01,$WY18P,$IBB6")
    }

    func testCropsEachDesignToWhereItsRendersPutTheCar() {
        XCTAssertEqual(VehicleImage.builderImage(for: paint("PearlWhite", .model3, "Aero18"), vin: "5YJ3E1EA7KF000001")?.crop,
                       .init(x: 0.05, y: 0.22, width: 0.89, height: 0.57))
        XCTAssertEqual(VehicleImage.builderImage(for: paint("PearlWhite", .model3), vin: "LRW3E7FS2RC000001")?.crop,
                       .init(x: 0.21, y: 0.24, width: 0.59, height: 0.48))
    }

    func testLeavesModelsTeslaCantDrawToThePhoto() {
        XCTAssertNil(VehicleImage.builderImage(for: paint("PearlWhite", .modelS), vin: "5YJSA1E2XNF000001")) // drawn as the 2012 car
        XCTAssertNil(VehicleImage.builderImage(for: paint("PearlWhite", .modelX), vin: "5YJXCAE2XLF000001")) // drawn without wheels
        XCTAssertNil(VehicleImage.builderImage(for: paint("PearlWhite", .cybertruck), vin: "7G2CEHED5RA000001"))
        XCTAssertNil(VehicleImage.builderImage(for: paint("PearlWhite", .unknown), vin: noYear))
    }

    func testReadsTheModelFromTheVINWhenTheConfigDoesntSay() {
        XCTAssertEqual(param(VehicleImage.builderImage(for: paint("PearlWhite", .unknown), vin: "5YJ3E1EA7KF000001"), "model"), "m3")
    }

    func testWaitsForTheCarsReportedPaintRatherThanDrawOneThatIsntTheCars() {
        // A newly linked car: the vehicles row has the model and option codes, the paint comes later.
        XCTAssertNil(VehicleImage.builderImage(for: VehicleConfig(model: .model3), vin: "5YJ3E1EA7KF000001"))
        // The vehicle list's placeholder option codes (Solid Black, 19-inch wheels) aren't the car's paint.
        let placeholder = "AD15,MDL3,PBSB,RENA,BT37,ID3W,RF3G,S3PB,DRLH,DV2W,W39B,APF0,COUS,BC3B,CH07,PC30,FC3P,FG31,GLFR,HL31,HM31,IL31,LTPB,MR31,FM3B,RS3H,SA3P,STCP,SC04,SU3C,T3CA,TW00,TM00,UT3P,WR00,AU3P,APH3,AF00,ZCST,MI00,CDM0"
            .split(separator: ",").map(String.init)
        XCTAssertNil(VehicleImage.builderImage(for: VehicleConfig(model: .model3, optionCodes: placeholder), vin: "5YJ3E1EA7KF000001"))
        XCTAssertNil(VehicleImage.builderImage(for: VehicleConfig(model: .model3, exteriorColor: nil, optionCodes: ["PMNG"]), vin: "5YJ3E1EA7JF000001"))
        XCTAssertNil(VehicleImage.builderImage(for: paint("SomeNewPaint", .modelY, "Gemini19"), vin: "5YJYGDEE5MF000001"))
        XCTAssertNil(VehicleImage.builderImage(for: nil, vin: "LRW3E7FS2RC000001"))
    }

    // MARK: Byte-for-byte agreement with the web

    /// (model, exterior colour, wheel type, VIN, the web's builderImage URL, the web's photo key),
    /// printed by running web/src/ui/vehiclePhotos.ts on the same inputs.
    let golden: [(VehicleModel, String?, String?, String, String?, String?)] = [
        (.model3, "DeepBlue", "Stiletto19", "5YJ3E1EA7KF000001", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24PPSB%2C%24W39B&view=STUD_3QTR&model=m3&size=800&bkba_opt=1", "model-3-2017"),
        (.model3, "Pearl White", "Stiletto20", "5YJ3E1EA7KF000001", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24PPSW%2C%24W32P&view=STUD_3QTR&model=m3&size=800&bkba_opt=1", "model-3-2017"),
        (.model3, "MidnightSilver", "Aero18", "5YJ3E1EA7PF000001", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24PMNG%2C%24W38B&view=STUD_3QTR&model=m3&size=800&bkba_opt=1", "model-3-2017"),
        (.model3, "SolidBlack", "Uberturbine21", "5YJ3E1EA7KF000001", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24PBSB%2C%24W38B&view=STUD_3QTR&model=m3&size=800&bkba_opt=1", "model-3-2017"),
        (.model3, "RedMulticoat", "Sportwheel19", "5YJ3E1EA7RF000001", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24PPMR%2C%24W39B&view=STUD_3QTR&model=m3&size=800&bkba_opt=1", "model-3-2017"),
        (.model3, "PEARLWHITE", nil, "5YJ3E1EA7PF000001", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24PPSW%2C%24W38B&view=STUD_3QTR&model=m3&size=800&bkba_opt=1", "model-3-2017"),
        (.model3, "PearlWhite", "", "5YJ3E1EA7RF000001", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24MT367%2C%24PPSW%2C%24W38C%2C%24IBB8&view=STUD_FRONT34&model=m3&size=800&bkba_opt=1", "model-3"),
        (.model3, "UltraRed", "Glider18", "5YJ30123456789ABC", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24MT367%2C%24PR01%2C%24W38C%2C%24IBB8&view=STUD_FRONT34&model=m3&size=800&bkba_opt=1", "model-3"),
        (.model3, "StealthGrey", "Nova19", "5YJ3E1EA7KF000001", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24MT367%2C%24PN01%2C%24W38C%2C%24IBB8&view=STUD_FRONT34&model=m3&size=800&bkba_opt=1", "model-3"),
        (.model3, "Quicksilver", "Warp20", "LRW3E7FS2PC000001", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24MT367%2C%24PN00%2C%24W38C%2C%24IBB8&view=STUD_FRONT34&model=m3&size=800&bkba_opt=1", "model-3"),
        (.model3, "DiamondBlack", "Base19", "LRW3E7FS2RC000001", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24MT367%2C%24PX02%2C%24W38C%2C%24IBB8&view=STUD_FRONT34&model=m3&size=800&bkba_opt=1", "model-3"),
        (.model3, "MarineBlue", nil, "AAAAAAAAA0A000001", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24MT367%2C%24PB02%2C%24W38C%2C%24IBB8&view=STUD_FRONT34&model=m3&size=800&bkba_opt=1", "model-3"),
        (.model3, "deep blue", "Pinwheel18", "5yj3e1ea7kf000001", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24PPSB%2C%24W38B&view=STUD_3QTR&model=m3&size=800&bkba_opt=1", "model-3-2017"),
        (.modelY, "RedMulticoat", "Induction20", "5YJYGDEE5MF000001", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24PPMR%2C%24WY20P&view=STUD_3QTR&model=my&size=800&bkba_opt=1", "model-y-2020"),
        (.modelY, "MidnightSilver", "Apollo19", "5YJYGDEE5MF000001", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24PMNG%2C%24WY19B&view=STUD_3QTR&model=my&size=800&bkba_opt=1", "model-y-2020"),
        (.modelY, "ObsidianBlack", "Uberturbine21", "7SAYGDEE5RF000001", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24PMBL%2C%24WY21P&view=STUD_3QTR&model=my&size=800&bkba_opt=1", "model-y-2020"),
        (.modelY, "SilverMetallic", "Stiletto20", "5YJYGDEE5MF000001", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24PMSS%2C%24WY19B&view=STUD_3QTR&model=my&size=800&bkba_opt=1", "model-y-2020"),
        (.modelY, "PearlWhite", nil, "7SAYGDEE5RF000001", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24PPSW%2C%24WY19B&view=STUD_3QTR&model=my&size=800&bkba_opt=1", "model-y-2020"),
        (.modelY, "DiamondBlack", "Aperture18", "7SAYGDEE5SF000001", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24MTY97%2C%24PX02%2C%24WY18P%2C%24IBB6&view=FRONT34&model=my&size=800&bkba_opt=1", "model-y"),
        (.modelY, "MidnightCherryRed", "Crossflow19", "7SAYGDEE5RF000001", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24MTY97%2C%24PR00%2C%24WY18P%2C%24IBB6&view=FRONT34&model=my&size=800&bkba_opt=1", "model-y"),
        (.modelY, "UltraRed", "Helix20", "7SAYGDEE5TF000001", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24MTY97%2C%24PR01%2C%24WY18P%2C%24IBB6&view=FRONT34&model=my&size=800&bkba_opt=1", "model-y"),
        (.modelY, "Quicksilver", "Gemini19", "7SAYGDEE5TF000001", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24PN00%2C%24WY19B&view=STUD_3QTR&model=my&size=800&bkba_opt=1", "model-y-2020"),
        (.modelY, "StealthGrey", nil, "5YJYGDEE5MF0000012", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24MTY97%2C%24PN01%2C%24WY18P%2C%24IBB6&view=FRONT34&model=my&size=800&bkba_opt=1", "model-y"),
        (.unknown, "PearlWhite", "Aero18", "5YJ3E1EA7KF000001", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24PPSW%2C%24W38B&view=STUD_3QTR&model=m3&size=800&bkba_opt=1", "model-3-2017"),
        (.unknown, "PearlWhite", "Gemini19", "5YJYGDEE5MF000001", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24PPSW%2C%24WY19B&view=STUD_3QTR&model=my&size=800&bkba_opt=1", "model-y-2020"),
        (.model3, "PearlWhite", "Gemini19", "7SAYGDEE5RF000001", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24MT367%2C%24PPSW%2C%24W38C%2C%24IBB8&view=STUD_FRONT34&model=m3&size=800&bkba_opt=1", "model-3"),
        (.modelY, "PearlWhite", "Pinwheel18", "5YJ3E1EA7RF000001", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24PPSW%2C%24WY19B&view=STUD_3QTR&model=my&size=800&bkba_opt=1", "model-y-2020"),
        (.model3, "SomeNewPaint", "Aero18", "5YJ3E1EA7KF000001", nil, "model-3-2017"),
        (.model3, "", "Aero18", "5YJ3E1EA7KF000001", nil, "model-3-2017"),
        (.modelS, "PearlWhite", nil, "5YJSA1E2XNF000001", nil, "model-s"),
        (.modelX, "PearlWhite", nil, "5YJXCAE2XLF000001", nil, "model-x"),
        (.cybertruck, "PearlWhite", nil, "7G2CEHED5RA000001", nil, "cybertruck"),
        (.unknown, "PearlWhite", nil, "AAAAAAAAA0A000001", nil, nil),
        (.unknown, "PearlWhite", nil, "5YJ3E1EA7", "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24MT367%2C%24PPSW%2C%24W38C%2C%24IBB8&view=STUD_FRONT34&model=m3&size=800&bkba_opt=1", "model-3"),
    ]

    func testURLsAndPhotosMatchTheWebByteForByte() {
        for (model, exterior, wheel, vin, url, photo) in golden {
            let config = VehicleConfig(model: model, exteriorColor: exterior, wheelType: wheel)
            let label = "\(model) \(exterior ?? "nil") \(wheel ?? "nil") \(vin)"
            XCTAssertEqual(VehicleImage.builderImage(for: config, vin: vin)?.url.absoluteString, url, label)
            XCTAssertEqual(VehicleImage.photo(for: config, vin: vin)?.key, photo, label)
        }
    }

    func testEncodesTheQueryAsURLSearchParamsAndPathsAsEncodeURI() {
        // As node prints new URLSearchParams({ k }).toString() and encodeURI(…).
        XCTAssertEqual(VehicleImage.formEncode("a b$,~é*-._!'()"), "a+b%24%2C%7E%C3%A9*-._%21%27%28%29")
        XCTAssertEqual(VehicleImage.encodeURI("a b$,~é*-._!'()#%[]"), "a%20b$,~%C3%A9*-._!'()#%25%5B%5D")
    }

    // MARK: The fixtures' car

    func testTheFixtureCarGetsTheCurrentModel3InItsReportedPaint() {
        // The vehicles row has no paint yet; the latest snapshot reports UltraRed on Glider18 wheels.
        let row = VehicleConfig(model: .model3)
        let snapshot = VehicleConfig(model: .model3, trimBadging: "50", exteriorColor: "UltraRed", wheelType: "Glider18")
        XCTAssertNil(VehicleImage.builderImage(for: row, vin: testVIN))
        XCTAssertEqual(VehicleImage.photo(for: row, vin: testVIN), .model3) // no year, no wheels: the current design
        let b = VehicleImage.builderImage(for: snapshot, vin: testVIN)
        XCTAssertEqual(options(b), "$MT367,$PR01,$W38C,$IBB8")
        XCTAssertEqual(param(b, "view"), "STUD_FRONT34")
        XCTAssertEqual(b?.crop, VehicleImage.currentCrop)
        XCTAssertEqual(VehicleImage.choices(for: snapshot, vin: testVIN), [.builder(b!), .photo(.model3)])
        XCTAssertEqual(VehicleImage.choices(for: row, vin: testVIN), [.photo(.model3)])
        XCTAssertEqual(VehicleImage.choices(for: nil, vin: noYear), [])
    }

    func testTheFixtureRowsDecodeToTheSameImages() throws {
        let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("Fixtures/server-rows.json")
        guard let data = try? Data(contentsOf: url) else { throw XCTSkip("Fixtures/server-rows.json isn't here") }
        struct Rows: Decodable {
            struct Vehicle: Decodable {
                struct Snapshot: Decodable { let config: VehicleConfig? }
                let vin: String
                let config: VehicleConfig?
                let latest_snapshot: Snapshot?
            }
            let vehicle: Vehicle
        }
        let v = try JSONDecoder().decode(Rows.self, from: data).vehicle
        XCTAssertNil(VehicleImage.builderImage(for: v.config, vin: v.vin))
        XCTAssertEqual(VehicleImage.photo(for: v.config, vin: v.vin)?.key, "model-3")
        XCTAssertEqual(VehicleImage.builderImage(for: v.latest_snapshot?.config, vin: v.vin)?.url.absoluteString,
                       "https://static-assets.tesla.com/configurator/compositor?context=design_studio_2&options=%24MT367%2C%24PR01%2C%24W38C%2C%24IBB8&view=STUD_FRONT34&model=m3&size=800&bkba_opt=1")
    }

    // MARK: The render frame

    func testTheFrameHasTheCroppedCarsProportions() throws {
        let legacy = try XCTUnwrap(VehicleImage.builderImage(for: paint("PearlWhite", .model3, "Aero18"), vin: "5YJ3E1EA7KF000001"))
        XCTAssertEqual(legacy.aspectRatio, (0.89 * 720) / (0.57 * 405), accuracy: 1e-9)
        let current = try XCTUnwrap(VehicleImage.builderImage(for: paint("PearlWhite", .model3), vin: "LRW3E7FS2RC000001"))
        XCTAssertEqual(current.aspectRatio, (0.59 * 720) / (0.48 * 405), accuracy: 1e-9)
    }

    // MARK: Photo table and credits

    func testPhotoTableMatchesTheWebs() {
        XCTAssertEqual(VehiclePhoto.all.map(\.key), ["model-s", "model-3", "model-3-2017", "model-x", "model-y", "model-y-2020", "cybertruck"])
        XCTAssertEqual(VehiclePhoto.all.map(\.source.absoluteString), [
            "https://commons.wikimedia.org/wiki/File:22_Tesla_Model_S_Plaid.jpg",
            "https://commons.wikimedia.org/wiki/File:24_Tesla_Model_3_Long_Range.jpg",
            "https://commons.wikimedia.org/wiki/File:22_Tesla_Model_3_Long_Range.jpg",
            "https://commons.wikimedia.org/wiki/File:Tesla_Model_X_Plaid_Shadow_Grey_01.jpg",
            "https://commons.wikimedia.org/wiki/File:26_Tesla_Model_Y_Long_Range.jpg",
            "https://commons.wikimedia.org/wiki/File:23_Tesla_Model_Y_Long_Range.jpg",
            "https://commons.wikimedia.org/wiki/File:2024_Tesla_Cybertruck,_front_left,_07-27-2024.jpg",
        ])
        XCTAssertEqual(VehiclePhoto.model3Legacy.label, "Model 3 (2017–2023)")
        XCTAssertEqual(VehiclePhoto.modelYLegacy.label, "Model Y (2020–2024)")
        XCTAssertEqual(VehiclePhoto.modelX.license, .ccBySA4)
        XCTAssertTrue(VehiclePhoto.modelX.license.requiresAttribution)
        XCTAssertEqual(VehiclePhoto.modelX.license.url.absoluteString, "https://creativecommons.org/licenses/by-sa/4.0/")
        XCTAssertEqual(VehiclePhoto.modelS.license.url.absoluteString, "https://creativecommons.org/publicdomain/zero/1.0/")
        XCTAssertEqual(VehiclePhoto.all.filter(\.license.requiresAttribution), [.modelX])
        XCTAssertEqual(VehiclePhoto.model3.path, "/vehicles/model-3.webp")
        let origin = URL(string: "https://teslalink.vercel.app")!
        XCTAssertEqual(VehiclePhoto.cybertruck.url(origin: origin).absoluteString, "https://teslalink.vercel.app/vehicles/cybertruck.webp")
        XCTAssertEqual(VehiclePhoto.cybertruck.url(origin: origin.appendingPathComponent("app")).absoluteString,
                       "https://teslalink.vercel.app/vehicles/cybertruck.webp")
    }

    /// The web's photo files and CREDITS.md, when the repository is checked out around the package.
    private func vehiclesFolder() throws -> URL {
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 { root.deleteLastPathComponent() } // …/Packages/TeslaLinkCore/Tests/TeslaLinkCoreTests/<file>
        let dir = root.appendingPathComponent("web/public/vehicles")
        guard FileManager.default.fileExists(atPath: dir.appendingPathComponent("CREDITS.md").path) else {
            throw XCTSkip("web/public/vehicles isn't next to the package")
        }
        return dir
    }

    func testEachPhotoMatchesItsFileAndIsCredited() throws {
        let dir = try vehiclesFolder()
        let credits = try String(contentsOf: dir.appendingPathComponent("CREDITS.md"), encoding: .utf8)
        for p in VehiclePhoto.all {
            let file = [UInt8](try Data(contentsOf: dir.appendingPathComponent("\(p.key).webp")))
            XCTAssertGreaterThan(file.count, 30, p.key)
            guard file.count > 30 else { continue }
            // Extended WebP (VP8X, used for alpha): canvas width − 1 and height − 1, 24-bit little-endian.
            XCTAssertEqual(String(decoding: file[12..<16], as: UTF8.self), "VP8X", p.key)
            let le24 = { (i: Int) in Int(file[i]) | Int(file[i + 1]) << 8 | Int(file[i + 2]) << 16 }
            XCTAssertEqual(le24(24) + 1, p.width, p.key)
            XCTAssertEqual(le24(27) + 1, p.height, p.key)
            for s in ["\(p.key).webp", p.label, p.title, p.author, p.license.rawValue, p.source.absoluteString] {
                XCTAssertTrue(credits.contains(s), "CREDITS.md doesn't mention \(s)")
            }
        }
    }
}

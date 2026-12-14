"""Reuse the approved slide source to export editable PowerPoint and a PDF copy.

Run with: python build_editable.py
Dependencies: python-pptx, reportlab, pymupdf, Pillow.
The original PDF and generator are never overwritten.
"""

from io import BytesIO

from PIL import Image
from pptx import Presentation
from pptx.dml.color import RGBColor
from pptx.enum.shapes import MSO_CONNECTOR, MSO_SHAPE
from pptx.enum.text import MSO_ANCHOR, MSO_AUTO_SIZE
from pptx.util import Pt
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfgen import canvas

import build_presentation as source


PPTX = source.OUT / "diff-propuesta-academica-editable.pptx"
PDF = source.OUT / "diff-propuesta-academica-con-plantilla.pdf"


def rgb(color):
    return RGBColor(*(round(component * 255) for component in (color.red, color.green, color.blue)))


class EditableCanvas:
    """Mirror only the drawing operations used by build_presentation.py."""

    def __init__(self):
        self.pdf = canvas.Canvas(str(PDF), pagesize=(source.W, source.H))
        self.deck = Presentation()
        self.deck.slide_width, self.deck.slide_height = Pt(source.W), Pt(source.H)
        self.slide = None
        self.text_runs = []
        self.reset_style()

    def reset_style(self):
        self.fill = self.stroke = source.BG
        self.line_width = 1
        self.font, self.size = "Diff", 12

    def __getattr__(self, name):
        return getattr(self.pdf, name)

    def page(self):
        if self.slide is None:
            self.slide = self.deck.slides.add_slide(self.deck.slide_layouts[6])
            self.slide.background.fill.solid()
            self.slide.background.fill.fore_color.rgb = rgb(source.BG)
        return self.slide

    def setFillColor(self, color):
        self.fill = color
        self.pdf.setFillColor(color)

    def setStrokeColor(self, color):
        self.stroke = color
        self.pdf.setStrokeColor(color)

    def setLineWidth(self, width):
        self.line_width = width
        self.pdf.setLineWidth(width)

    def setFont(self, font, size):
        self.font, self.size = font, size
        self.pdf.setFont(font, size)

    def style(self, shape, stroke, fill):
        if fill:
            shape.fill.solid()
            shape.fill.fore_color.rgb = rgb(self.fill)
        else:
            shape.fill.background()
        if stroke:
            shape.line.color.rgb = rgb(self.stroke)
            shape.line.width = Pt(self.line_width)
        else:
            shape.line.fill.background()

    def rect(self, x, y, width, height, stroke=1, fill=0):
        self.pdf.rect(x, y, width, height, stroke=stroke, fill=fill)
        shape = self.page().shapes.add_shape(MSO_SHAPE.RECTANGLE, Pt(x), Pt(source.H-y-height), Pt(width), Pt(height))
        self.style(shape, stroke, fill)

    def roundRect(self, x, y, width, height, radius, stroke=1, fill=0):
        self.pdf.roundRect(x, y, width, height, radius, stroke=stroke, fill=fill)
        shape = self.page().shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Pt(x), Pt(source.H-y-height), Pt(width), Pt(height))
        shape.adjustments[0] = min(radius / min(width, height), 0.5)
        self.style(shape, stroke, fill)

    def circle(self, x, y, radius, stroke=1, fill=0):
        self.pdf.circle(x, y, radius, stroke=stroke, fill=fill)
        shape = self.page().shapes.add_shape(MSO_SHAPE.OVAL, Pt(x-radius), Pt(source.H-y-radius), Pt(radius*2), Pt(radius*2))
        self.style(shape, stroke, fill)

    def line(self, x1, y1, x2, y2):
        self.pdf.line(x1, y1, x2, y2)
        shape = self.page().shapes.add_connector(MSO_CONNECTOR.STRAIGHT, Pt(x1), Pt(source.H-y1), Pt(x2), Pt(source.H-y2))
        shape.line.color.rgb = rgb(self.stroke)
        shape.line.width = Pt(self.line_width)

    def drawString(self, x, y, text):
        self.pdf.drawString(x, y, text)
        if not text:
            return
        width = pdfmetrics.stringWidth(text, self.font, self.size)
        # Fixed line positions preserve the approved wrapping and hierarchy.
        # Google Slides re-enables wrapping on import. Reserve the remaining
        # canvas width so font fallback cannot split a pre-wrapped source line.
        shape = self.page().shapes.add_textbox(Pt(x), Pt(source.H-y-self.size), Pt(source.W-x), Pt(self.size*1.5))
        frame = shape.text_frame
        frame.clear()
        frame.word_wrap = False
        frame.auto_size = MSO_AUTO_SIZE.NONE
        frame.vertical_anchor = MSO_ANCHOR.TOP
        frame.margin_left = frame.margin_right = frame.margin_top = frame.margin_bottom = 0
        paragraph = frame.paragraphs[0]
        paragraph.space_before = paragraph.space_after = Pt(0)
        paragraph.line_spacing = 1.0
        run = paragraph.add_run()
        run.text = text
        run.font.name = "DejaVu Sans"
        run.font.size = Pt(self.size)
        run.font.bold = self.font.endswith("-Bold")
        run.font.color.rgb = rgb(self.fill)
        self.text_runs.append((len(self.deck.slides), x, y, width, run))

    def drawCentredString(self, x, y, text):
        self.drawString(x-pdfmetrics.stringWidth(text, self.font, self.size)/2, y, text)

    def drawRightString(self, x, y, text):
        self.drawString(x-pdfmetrics.stringWidth(text, self.font, self.size), y, text)

    def drawImage(self, image, x, y, width, height, **kwargs):
        self.pdf.drawImage(image, x, y, width=width, height=height, **kwargs)
        # ImageReader retains source transparency; preserve the original asset.
        data = BytesIO()
        image._image.save(data, format="PNG")
        data.seek(0)
        self.page().shapes.add_picture(data, Pt(x), Pt(source.H-y-height), Pt(width), Pt(height))

    def linkURL(self, url, rect, **kwargs):
        self.pdf.linkURL(url, rect, **kwargs)
        x0, y0, x1, y1 = rect
        for page, x, y, width, run in reversed(self.text_runs):
            if page == len(self.deck.slides) and x0 <= x <= x1 and y0 <= y <= y1:
                run.hyperlink.address = url
                run.font.color.rgb = rgb(source.BLUE)
                run.font.underline = False
                break

    def showPage(self):
        self.pdf.showPage()
        self.slide = None
        self.reset_style()

    def save(self):
        self.pdf.save()
        self.deck.core_properties.title = "Diff — propuesta académica editable"
        self.deck.core_properties.subject = "Plantilla vacía seguida de la presentación original"
        self.deck.save(PPTX)


def verify():
    deck = Presentation(PPTX)
    original = source.pymupdf.open(source.PDF)
    exported = source.pymupdf.open(PDF)
    assert len(deck.slides) == len(exported) == len(original)+1 == 14
    assert not any(shape.has_text_frame and shape.text for shape in deck.slides[0].shapes)
    assert len(deck.slides[0].shapes) == 2, "Template must contain background only"
    assert not exported[0].get_text().strip()
    for index, page in enumerate(original, 1):
        # Compare visible content, ignoring metadata and independent PDF encoding.
        assert page.get_text() == exported[index].get_text(), f"Text changed on original slide {index}"
        assert page.get_pixmap().samples == exported[index].get_pixmap().samples, f"Design changed on original slide {index}"
        expected = page.get_text().split()
        actual = " ".join(shape.text for shape in deck.slides[index].shapes if shape.has_text_frame).split()
        assert expected == actual, f"Editable text missing on slide {index}"
    expected_urls = {url for _, urls in source.SOURCES.values() for url in urls}
    actual_urls = {run.hyperlink.address for slide in deck.slides for shape in slide.shapes if shape.has_text_frame for paragraph in shape.text_frame.paragraphs for run in paragraph.runs if run.hyperlink.address}
    assert expected_urls <= actual_urls
    preview = source.OUT / "editable-previews"
    preview.mkdir(exist_ok=True)
    tiles = []
    for index, page in enumerate(exported, 1):
        pix = page.get_pixmap(matrix=source.pymupdf.Matrix(0.75, 0.75), alpha=False)
        pix.save(preview / f"slide-{index:02d}.png")
        tile = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
        tile.thumbnail((480, 270))
        tiles.append(tile)
    contact = Image.new("RGB", (480*3, 270*5), "#0A0E12")
    for index, tile in enumerate(tiles):
        contact.paste(tile, ((index%3)*480, (index//3)*270))
    contact.save(preview / "contact-sheet.png")
    print("Verified: 14 slides; empty template; original PDF visuals and text unchanged; native editable text; source hyperlinks retained.")


def main():
    output = EditableCanvas()
    source.background(output)
    output.showPage()
    for draw in (source.draw_cover, source.draw_problem, source.draw_current,
                 source.draw_landscape, source.draw_competitors, source.draw_solution,
                 source.draw_product_map, source.draw_general_objective,
                 source.draw_specific_objectives, source.draw_matrix,
                 source.draw_scope, source.draw_close, source.draw_sources):
        draw(output)
    output.save()
    verify()
    print(PPTX)
    print(PDF)


if __name__ == "__main__":
    main()
